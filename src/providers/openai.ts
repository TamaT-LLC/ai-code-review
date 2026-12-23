import {
  SUBMIT_REVIEW_SCHEMA,
  estimateCostUsd,
  extractJsonFromText,
  normalizeReviewResult,
} from "../prompt.ts";
import { REPO_TOOL_DEFINITIONS, executeReadOnlyTool } from "../tools.ts";
import type { OpenAiReasoningEffort, ProviderRunResult } from "../types.ts";
import { ApiError } from "./anthropic.ts";

interface OpenAiFunctionCallItem {
  type: "function_call";
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
}

interface OpenAiMessageContentPart {
  type: string;
  text?: string;
}

interface OpenAiMessageItem {
  type: "message";
  role?: string;
  content?: OpenAiMessageContentPart[];
}

type OpenAiOutputItem = OpenAiFunctionCallItem | OpenAiMessageItem | { type: string };

interface OpenAiResponsesPayload {
  id: string;
  output?: OpenAiOutputItem[];
  output_text?: string;
  usage?: {
    input_tokens?: number;
    input_tokens_details?: {
      cached_tokens?: number;
    };
    output_tokens?: number;
  };
}

function isFunctionCallItem(item: OpenAiOutputItem): item is OpenAiFunctionCallItem {
  return (
    Boolean(item && typeof item === "object") &&
    item.type === "function_call" &&
    typeof (item as OpenAiFunctionCallItem).name === "string" &&
    typeof (item as OpenAiFunctionCallItem).call_id === "string"
  );
}

function extractResponseText(data: OpenAiResponsesPayload): string {
  if (typeof data.output_text === "string" && data.output_text.trim()) {
    return data.output_text;
  }

  const chunks: string[] = [];
  for (const item of data.output ?? []) {
    if (item && item.type === "message") {
      for (const part of (item as OpenAiMessageItem).content ?? []) {
        if (typeof part.text === "string" && part.text) {
          chunks.push(part.text);
        }
      }
    }
  }
  return chunks.join("\n");
}

export async function runOpenAiReview(params: {
  authHeaders: Record<string, string>;
  model: string;
  reasoningEffort?: OpenAiReasoningEffort;
  systemPrompt: string;
  userPrompt: string;
  workspaceRoot: string;
  maxToolTurns: number;
  fetchImpl?: typeof fetch;
}): Promise<ProviderRunResult> {
  const {
    authHeaders,
    model,
    reasoningEffort = "medium",
    systemPrompt,
    userPrompt,
    workspaceRoot,
    maxToolTurns,
    fetchImpl = fetch,
  } = params;

  const submitTool = {
    type: "function",
    name: "submit_review",
    description:
      "Submit the final structured code review once all necessary code verification is complete.",
    parameters: SUBMIT_REVIEW_SCHEMA,
  };

  const allTools = [
    ...REPO_TOOL_DEFINITIONS.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
    submitTool,
  ];

  let previousResponseId: string | undefined;
  let currentInput: unknown = [
    {
      role: "user",
      content: userPrompt,
    },
  ];

  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let toolTurnsUsed = 0;

  for (let turn = 0; turn <= maxToolTurns; turn += 1) {
    const isFinalTurn = turn === maxToolTurns;

    // Keep `tools` identical across turns to preserve prefix caching & reasoning state
    const requestBody: Record<string, unknown> = {
      model,
      instructions: systemPrompt,
      input: currentInput,
      reasoning: { effort: reasoningEffort },
      tools: allTools,
      tool_choice: "auto",
      max_output_tokens: 8192,
    };
    if (previousResponseId) {
      requestBody.previous_response_id = previousResponseId;
    }

    const res = await fetchImpl("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify(requestBody),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new ApiError(res.status, `OpenAI API HTTP ${res.status}: ${errText.slice(0, 600)}`);
    }

    const data = (await res.json()) as OpenAiResponsesPayload;
    previousResponseId = data.id;

    const inTok = data.usage?.input_tokens ?? 0;
    const cachedTok = data.usage?.input_tokens_details?.cached_tokens ?? 0;
    const outTok = data.usage?.output_tokens ?? 0;

    totalInput += inTok;
    totalCached += cachedTok;
    totalOutput += outTok;

    const fnCalls = (data.output ?? []).filter(isFunctionCallItem);

    // Check if the model invoked `submit_review`
    const submitCall = fnCalls.find((c) => c.name === "submit_review");
    if (submitCall) {
      let parsedArgs: unknown = {};
      try {
        parsedArgs = JSON.parse(submitCall.arguments || "{}");
      } catch {
        parsedArgs = extractJsonFromText(submitCall.arguments || "{}");
      }
      const review = normalizeReviewResult(parsedArgs);
      const usage = estimateCostUsd("openai", model, totalInput, totalCached, totalOutput);
      return {
        provider: "openai",
        model,
        reasoningEffort,
        review,
        usage,
        toolTurnsUsed,
      };
    }

    // Execute read-only exploration tools if requested and turns remain
    if (fnCalls.length > 0 && !isFinalTurn) {
      toolTurnsUsed += 1;
      const toolOutputs: Array<Record<string, unknown>> = fnCalls.map((call) => {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        return {
          type: "function_call_output",
          call_id: call.call_id,
          output: executeReadOnlyTool(workspaceRoot, call.name, parsedArgs),
        };
      });
      if (turn + 1 === maxToolTurns) {
        toolOutputs.push({
          role: "user",
          content:
            "Tool exploration turn limit reached. Call `submit_review` now with your final structured review.",
        });
      }
      currentInput = toolOutputs;
      continue;
    }

    // Fallback: parse structured JSON from output_text if no function call was emitted
    const fullText = extractResponseText(data);
    if (fullText.trim()) {
      const review = normalizeReviewResult(extractJsonFromText(fullText));
      const usage = estimateCostUsd("openai", model, totalInput, totalCached, totalOutput);
      return {
        provider: "openai",
        model,
        reasoningEffort,
        review,
        usage,
        toolTurnsUsed,
      };
    }
  }

  throw new Error("OpenAI review loop terminated without producing a review result.");
}
