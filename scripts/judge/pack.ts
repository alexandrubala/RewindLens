import type { DiagnosisReport } from "../../src/causal/report.ts";
import { sha256 } from "../../src/core/canonical.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { release, type Publication } from "../../src/evidence/publication.ts";
import { Refused } from "../evidence/projection.ts";

export const PACK = "docs/judge";

/** The copies that were read before they got out, each by its bytes. Another text under one of these names is not written, and not passed by a check. */
export const COPIES = [
  { file: "orders-1.json", report: "live-v7-4de835e-orders-1", bytes: 121496, sha256: "20ae0c576ee1365426e47a441995e00202dad16c0f23ca17859738a10b7ebbbf" },
  { file: "orders-2.json", report: "live-v7-4de835e-orders-2", bytes: 121493, sha256: "44db32c3d8a3eaed69a72a4493bbe5889bae2b01c0a009f9ecb842ce3ba3c0ca" },
  { file: "holds.json", report: "live-v7-4de835e-holds", bytes: 104426, sha256: "67f2701f057838bd830e7ea9bb27ed28063012ea3a13ecf3c4012f233e63579c" },
] as const;

/** A public copy as `rewindlens publish` writes it, and only when that needs nobody's word that it was read. */
export function copyOf(report: DiagnosisReport): string {
  let made: ReturnType<typeof release>;
  try {
    made = release(report);
  } catch (error) {
    if (error instanceof UsageError) throw new Refused(error.message);
    throw error;
  }
  if (!made.released) throw new Refused(`the filter for public copies holds this report back: ${made.unreviewed.length} places in it have words that nobody is known to have read`);
  return made.text;
}

export function needPinned({ file, bytes, sha256: digest }: (typeof COPIES)[number], text: string): void {
  if (Buffer.byteLength(text) !== bytes || sha256(text) !== digest) throw new Refused(`${file} would have other bytes than the copy that was read. Read it, and then write its digest into scripts/judge/pack.ts`);
}

export function manifestOf(files: ReadonlyMap<string, string>): string {
  const entries = COPIES.map(({ file, bytes, sha256: digest }) => {
    const { incident, source } = JSON.parse(files.get(file)!) as Publication;
    return { file, incident: incident.id, runId: source.runId, bytes, sha256: digest, privateReportDigest: source.digest };
  });
  return `${JSON.stringify({ schema: "rewind.judge-pack/1", files: entries }, null, 2)}\n`;
}
