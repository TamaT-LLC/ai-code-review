import type { ProviderRunResult, ReviewFinding, ReviewResult, Severity } from "./types.ts";

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 3,
  major: 2,
  minor: 1,
};

function shortModelLabel(model: string): string {
  if (/opus/i.test(model)) return "Opus 5.6";
  if (/sonnet/i.test(model)) return "Sonnet 5.6";
  if (/astra/i.test(model)) return "GPT-6.3 Astra";
  if (/neon/i.test(model)) return "Gemini 4 Neon";
  return model;
}

function findingsOverlap(a: ReviewFinding, b: ReviewFinding): boolean {
  if (a.path !== b.path) return false;
  const aStart = a.line;
  const aEnd = a.end_line ?? a.line;
  const bStart = b.line;
  const bEnd = b.end_line ?? b.line;
  return Math.max(aStart, bStart) <= Math.min(aEnd, bEnd) + 3;
}

/**
 * Merges two independent frontier-model reviews (e.g. Claude Opus 5.6 × GPT-6.3 Astra)
 * into a unified, deduplicated consensus review:
 * - Overlapping findings on the same file/line range are merged and badged `🤝 両モデル一致`
 * - Non-overlapping verified findings are tagged with the detecting model label
 * - Minor findings remain capped at 3 total to prevent review noise
 */
export function mergeCrossReviewResults(
  primaryRun: ProviderRunResult,
  secondaryRun: ProviderRunResult
): ProviderRunResult {
  const primaryLabel = shortModelLabel(primaryRun.model);
  const secondaryLabel = shortModelLabel(secondaryRun.model);

  const mergedFindings: ReviewFinding[] = [];
  const consumedSecondary = new Set<number>();

  for (const pf of primaryRun.review.findings) {
    let matchedIdx = -1;
    for (let i = 0; i < secondaryRun.review.findings.length; i += 1) {
      if (consumedSecondary.has(i)) continue;
      if (findingsOverlap(pf, secondaryRun.review.findings[i]!)) {
        matchedIdx = i;
        break;
      }
    }

    if (matchedIdx >= 0) {
      consumedSecondary.add(matchedIdx);
      const sf = secondaryRun.review.findings[matchedIdx]!;
      const topSeverity =
        SEVERITY_RANK[sf.severity] > SEVERITY_RANK[pf.severity] ? sf.severity : pf.severity;
      const supplemental =
        sf.body.trim() && sf.body.trim() !== pf.body.trim()
          ? `\n\n<details><summary>💡 ${secondaryLabel} からの補足視点</summary>\n\n${sf.body}\n\n</details>`
          : "";

      mergedFindings.push({
        path: pf.path,
        line: pf.line,
        end_line: pf.end_line ?? sf.end_line,
        severity: topSeverity,
        title: `🤝 [両モデル一致: ${primaryLabel} + ${secondaryLabel}] ${pf.title}`,
        body: `${pf.body}${supplemental}`,
        suggestion: pf.suggestion ?? sf.suggestion,
      });
    } else {
      mergedFindings.push({
        ...pf,
        title: `[${primaryLabel}] ${pf.title}`,
      });
    }
  }

  for (let i = 0; i < secondaryRun.review.findings.length; i += 1) {
    if (consumedSecondary.has(i)) continue;
    const sf = secondaryRun.review.findings[i]!;
    mergedFindings.push({
      ...sf,
      title: `[${secondaryLabel}] ${sf.title}`,
    });
  }

  // Sort critical -> major -> minor, and cap minor findings at 3 to avoid noise
  mergedFindings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  let minorKept = 0;
  const cappedFindings = mergedFindings.filter((f) => {
    if (f.severity !== "minor") return true;
    if (minorKept >= 3) return false;
    minorKept += 1;
    return true;
  });

  // Merge walkthroughs (prefer primary descriptions, append any extra files covered by secondary)
  const walkthroughMap = new Map<string, string>();
  for (const w of primaryRun.review.walkthrough) {
    walkthroughMap.set(w.path, w.summary);
  }
  for (const w of secondaryRun.review.walkthrough) {
    if (!walkthroughMap.has(w.path)) {
      walkthroughMap.set(w.path, w.summary);
    }
  }

  const hasCritical = cappedFindings.some((f) => f.severity === "critical");
  const hasMajor = cappedFindings.some((f) => f.severity === "major");
  const verdict: ReviewResult["verdict"] = hasCritical
    ? "request_changes"
    : hasMajor
      ? "comment"
      : "approve";

  const combinedSummary = [
    `**🔀 クロスモデル並列レビュー（\`${primaryRun.model}\` × \`${secondaryRun.model}\`）**`,
    "",
    `- **${primaryLabel}**: ${primaryRun.review.summary}`,
    `- **${secondaryLabel}**: ${secondaryRun.review.summary}`,
  ].join("\n");

  const resolvedNotes = [
    ...(primaryRun.review.resolved_thread_notes ?? []),
    ...(secondaryRun.review.resolved_thread_notes ?? []),
  ];
  const uniqueNotes = [...new Set(resolvedNotes)];

  const actionable = cappedFindings.filter(
    (f) => f.severity === "critical" || f.severity === "major"
  );
  const agentFixPrompt =
    actionable.length > 0
      ? [
          `以下のクロスモデルレビュー（${primaryLabel} × ${secondaryLabel}）の critical / major 指摘を確認し、妥当なものを修正した上で lint / typecheck / test を実行してください:`,
          ...actionable.map(
            (f, idx) => `${idx + 1}. [${f.severity}] ${f.path}:${f.line} - ${f.title}`
          ),
        ].join("\n")
      : undefined;

  return {
    provider: primaryRun.provider,
    model: primaryRun.model,
    secondaryModels: [secondaryRun.model],
    review: {
      summary: combinedSummary,
      verdict,
      walkthrough: [...walkthroughMap.entries()].slice(0, 15).map(([path, summary]) => ({
        path,
        summary,
      })),
      findings: cappedFindings,
      resolved_thread_notes: uniqueNotes.length > 0 ? uniqueNotes : undefined,
      agent_fix_prompt: agentFixPrompt,
    },
    usage: {
      inputTokens: primaryRun.usage.inputTokens + secondaryRun.usage.inputTokens,
      cachedInputTokens:
        primaryRun.usage.cachedInputTokens + secondaryRun.usage.cachedInputTokens,
      outputTokens: primaryRun.usage.outputTokens + secondaryRun.usage.outputTokens,
      estimatedCostUsd:
        primaryRun.usage.estimatedCostUsd + secondaryRun.usage.estimatedCostUsd,
    },
    toolTurnsUsed: primaryRun.toolTurnsUsed + secondaryRun.toolTurnsUsed,
  };
}
