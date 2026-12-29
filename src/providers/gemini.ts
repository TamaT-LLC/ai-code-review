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
      tools: [{ functionDeclarations: allDeclarations }],
      toolConfig: {
        functionCallingConfig: isFinalTurn
          ? {
              mode: "ANY",
              allowedFunctionNames: ["submit_review"],
            }
          : {
              mode: "AUTO",
            },
      },
      generationConfig: {
        temperature: 0.2,
        // Must comfortably exceed thinking budget on large 60+ file PRs (`thinkingLevel: HIGH`)
        maxOutputTokens: 32768,
        thinkingConfig: {
          thinkingLevel: isFinalTurn ? "LOW" : thinkingLevel,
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

  // Final safety net: if the tool loop still ended without `submit_review`, run one
  // tool-free structured JSON synthesis pass (`responseMimeType: application/json`).
  contents.push({
    role: "user",
    parts: [
      {
        text: "Return your final structured code review immediately as a single JSON object matching the submit_review schema (`summary`, `verdict`, `walkthrough`, `findings`).",
      },
    ],
  });

  const fallbackRes = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 16384,
        responseMimeType: "application/json",
        thinkingConfig: { thinkingLevel: "LOW" },
      },
    }),
  });

  if (fallbackRes.ok) {
    const fbData = (await fallbackRes.json()) as GeminiResponse;
    const fbUsage = fbData.usageMetadata ?? {};
    totalInput += fbUsage.promptTokenCount ?? 0;
    totalCached += fbUsage.cachedContentTokenCount ?? 0;
    totalOutput += (fbUsage.candidatesTokenCount ?? 0) + (fbUsage.thoughtsTokenCount ?? 0);

    const fbText = (fbData.candidates?.[0]?.content?.parts ?? [])
      .filter(isNonThoughtTextPart)
      .map((p) => p.text)
      .join("\n");
    if (fbText.trim()) {
      return {
        provider: "gemini",
        model,
        thinkingLevel,
        review: normalizeReviewResult(extractJsonFromText(fbText)),
        usage: estimateCostUsd("gemini", model, totalInput, totalCached, totalOutput),
        toolTurnsUsed,
      };
    }
  }

  throw new Error("Gemini review did not produce a final submit_review payload.");
}
