import {
  SUBMIT_REVIEW_SCHEMA,
  estimateCostUsd,
  extractJsonFromText,
  normalizeReviewResult,
} from "../prompt.ts";
import { REPO_TOOL_DEFINITIONS, executeReadOnlyTool } from "../tools.ts";
import type { GeminiThinkingLevel, ProviderRunResult } from "../types.ts";
import { ApiError } from "./anthropic.ts";

interface GeminiFunctionCallPart {
  functionCall: {
    name: string;
    args?: Record<string, unknown>;
  };
  thoughtSignature?: string;
}

interface GeminiTextPart {
  text: string;
  thought?: boolean;
}

type GeminiPart = GeminiFunctionCallPart | GeminiTextPart | Record<string, unknown>;

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

function isFunctionCallPart(part: GeminiPart): part is GeminiFunctionCallPart {
  return Boolean(part && typeof part === "object" && "functionCall" in part && part.functionCall);
}

function isNonThoughtTextPart(part: GeminiPart): part is GeminiTextPart {
  return Boolean(
    part &&
      typeof part === "object" &&
      "text" in part &&
      typeof (part as GeminiTextPart).text === "string" &&
      !(part as GeminiTextPart).thought
  );
}

export async function runGeminiReview(params: {
  apiKey: string;
  model: string;
  thinkingLevel: GeminiThinkingLevel;
  systemPrompt: string;
  userPrompt: string;
  workspaceRoot: string;
  maxToolTurns: number;
}): Promise<ProviderRunResult> {
  const { apiKey, model, thinkingLevel, systemPrompt, userPrompt, workspaceRoot, maxToolTurns } =
    params;

  const submitDecl = {
    name: "submit_review",
    description:
      "Submit the final structured code review once all necessary code verification is complete.",
    parameters: SUBMIT_REVIEW_SCHEMA,
  };

  const allDeclarations = [
    ...REPO_TOOL_DEFINITIONS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
    submitDecl,
  ];

  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [
    {
      role: "user",
      parts: [{ text: userPrompt }],
    },
  ];

  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let toolTurnsUsed = 0;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  for (let turn = 0; turn <= maxToolTurns; turn += 1) {
    const isFinalTurn = turn === maxToolTurns;

    const requestBody: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents,
      tools: [{ functionDeclarations: isFinalTurn ? [submitDecl] : allDeclarations }],
      toolConfig: {
        functionCallingConfig: {
          mode: "AUTO",
        },
      },
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 8192,
        thinkingConfig: {
          thinkingLevel,
        },
      },
    };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(requestBody),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new ApiError(res.status, `Gemini API HTTP ${res.status}: ${errText.slice(0, 600)}`);
    }

    const data = (await res.json()) as GeminiResponse;
    const usage = data.usageMetadata ?? {};
    totalInput += usage.promptTokenCount ?? 0;
    totalCached += usage.cachedContentTokenCount ?? 0;
    totalOutput += (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);

    const modelParts = data.candidates?.[0]?.content?.parts ?? [];
    const functionCalls = modelParts.filter(isFunctionCallPart);

    const submitCall = functionCalls.find((fc) => fc.functionCall.name === "submit_review");
    if (submitCall) {
      return {
        provider: "gemini",
        model,
        thinkingLevel,
        review: normalizeReviewResult(submitCall.functionCall.args ?? {}),
        usage: estimateCostUsd("gemini", model, totalInput, totalCached, totalOutput),
        toolTurnsUsed,
      };
    }

    if (functionCalls.length === 0) {
      const text = modelParts
        .filter(isNonThoughtTextPart)
        .map((p) => p.text)
        .join("\n");
      try {
        const parsed = extractJsonFromText(text);
        return {
          provider: "gemini",
          model,
          thinkingLevel,
          review: normalizeReviewResult(parsed),
          usage: estimateCostUsd("gemini", model, totalInput, totalCached, totalOutput),
          toolTurnsUsed,
        };
      } catch {
        contents.push({ role: "model", parts: modelParts });
        contents.push({
          role: "user",
          parts: [
            {
              text: "Now call the `submit_review` function with your final structured review result.",
            },
          ],
        });
        continue;
      }
    }

    toolTurnsUsed += 1;
    // Preserve full model parts (including thoughtSignature if present)
    contents.push({ role: "model", parts: modelParts });

    const responseParts: Array<Record<string, unknown>> = functionCalls.map((fc) => ({
      functionResponse: {
        name: fc.functionCall.name,
        response: {
          result: executeReadOnlyTool(
            workspaceRoot,
            fc.functionCall.name,
            fc.functionCall.args ?? {}
          ),
        },
      },
    }));

    if (turn + 1 === maxToolTurns) {
      responseParts.push({
        text: "Tool exploration turn limit reached. Call `submit_review` now with your final structured review.",
      });
    }

    contents.push({ role: "user", parts: responseParts });
  }

  throw new Error("Gemini review did not produce a final submit_review payload.");
}
