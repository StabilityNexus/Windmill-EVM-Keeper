import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function scanStateFile() {
  return (
    process.env.KEEPER_SCAN_STATE_FILE?.trim() ||
    path.join(os.homedir(), ".windmill-keeper", "scan-state.json")
  );
}

/**
 * @param {string} file
 * @param {{ chainId: string; contractAddress: string; deployBlock: number }} scope
 * @returns {number | null}
 */
export function loadScanState(file, scope) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      !parsed ||
      parsed.chainId !== scope.chainId ||
      String(parsed.contractAddress || "").toLowerCase() !==
        scope.contractAddress.toLowerCase() ||
      parsed.deployBlock !== scope.deployBlock ||
      typeof parsed.lastScannedBlock !== "number" ||
      !Number.isInteger(parsed.lastScannedBlock) ||
      parsed.lastScannedBlock < scope.deployBlock - 1
    ) {
      return null;
    }
    return parsed.lastScannedBlock;
  } catch {
    return null;
  }
}

/**
 * @param {string} file
 * @param {{ chainId: string; contractAddress: string; deployBlock: number; lastScannedBlock: number }} state
 */
export function saveScanState(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
