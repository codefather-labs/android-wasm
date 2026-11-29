// node validate.mjs FILE.wasm...: compile each module (validation only).
import { readFileSync } from "node:fs";
let bad = 0;
for (const f of process.argv.slice(2)) {
	try { new WebAssembly.Module(readFileSync(f)); }
	catch (e) { bad++; if (bad <= 5) console.log(`${f}: ${e.message}`); }
}
console.log(`validate: ${process.argv.length - 2 - bad} ok, ${bad} invalid`);
process.exit(bad ? 1 : 0);
