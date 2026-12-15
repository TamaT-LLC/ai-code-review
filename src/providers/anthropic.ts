import {
  SUBMIT_REVIEW_SCHEMA,
  estimateCostUsd,
  extractJsonFromText,
  normalizeReviewResult,
} from "../prompt.ts";
import { REPO_TOOL_DEFINITIONS, executeReadOnlyTool } from "../tools.ts";
import type { ProviderRunResult } from "../types.ts";

interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface AnthropicTextBlock {
  type: "text";
  text: string;
}

type AnthropicContentBlock = AnthropicToolUseBlock | AnthropicTextBlock | { type: string };

interface AnthropicMessageResponse {
  content: AnthropicContentBlock[];
  stop_reason: string;
  usage?: {
    input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens?: number;
  };
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export async function runAnthropicReview(params: {
  authHeaders: Record<string, string>;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  workspaceRoot: string;
  maxToolTurns: number;
}): Promise<ProviderRunResult> {
  const { authHeaders, model, systemPrompt, userPrompt, workspaceRoot, maxToolTurns } = params;

  const tools = [
    ...REPO_TOOL_DEFINITIONS.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    })),
    {
      name: "submit_review",
      description:
        "Submit the final structured code review once all necessary code verification is complete.",
      input_schema: SUBMIT_REVIEW_SCHEMA,
    },
  ];

  // Put cache_control on the system prompt and the large initial PR diff message
  const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: userPrompt,
          cache_control: { type: "ephemeral" },
        },
      ],
    },
  ];

  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let toolTurnsUsed = 0;

  for (let turn = 0; turn <= maxToolTurns; turn += 1) {
    const isFinalTurn = turn === maxToolTurns;

    const body: Record<string, unknown> = {
      model,
      max_tokens: 8192,
      system: [
        {
          type: "text",
          text: systemPrompt,
          cache_control: { type: "ephemeral" },
        },
      ],
      tools,
      tool_choice: isFinalTurn
        ? { type: "tool", name: "submit_review" }
        : { type: "auto" },
      messages,
    };

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...authHeaders,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new ApiError(res.status, `Anthropic API HTTP ${res.status}: ${errText.slice(0, 600)}`);
    }

    const data = (await res.json()) as AnthropicMessageResponse;
    const usage = data.usage ?? {};
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheCreate = usage.cache_creation_input_tokens ?? 0;
    totalInput += (usage.input_tokens ?? 0) + cacheRead + cacheCreate;
    totalCached += cacheRead;
    totalOutput += usage.output_tokens ?? 0;

    const toolUses = data.content.filter(
      (b): b is AnthropicToolUseBlock => b.type === "tool_use"
    );

    const submitCall = toolUses.find((t) => t.name === "submit_review");
    if (submitCall) {
      return {
        provider: "anthropic",
        model,
        review: normalizeReviewResult(submitCall.input),
        usage: estimateCostUsd("anthropic", model, totalInput, totalCached, totalOutput),
        toolTurnsUsed,
      };
    }

    if (toolUses.length === 0) {
      const text = data.content
        .filter((b): b is AnthropicTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      try {
        const parsed = extractJsonFromText(text);
        return {
          provider: "anthropic",
          model,
          review: normalizeReviewResult(parsed),
          usage: estimateCostUsd("anthropic", model, totalInput, totalCached, totalOutput),
          toolTurnsUsed,
        };
      } catch {
        // Ask explicitly for submit_review on next turn
        messages.push({ role: "assistant", content: data.content });
        messages.push({
          role: "user",
          content: "Please call the `submit_review` tool now with your structured findings.",
        });
        continue;
      }
    }

    toolTurnsUsed += 1;
    messages.push({ role: "assistant", content: data.content });

    const toolResults = toolUses.map((call) => ({
      type: "tool_result",
      tool_use_id: call.id,
      content: executeReadOnlyTool(workspaceRoot, call.name, call.input),
    }));

    messages.push({ role: "user", content: toolResults });
  }

  throw new Error("Anthropic review did not produce a final submit_review payload.");
}
