import { expect, test } from "bun:test";
import { isReverifyEligible } from "../src/engine/reverify-eligibility";
test("shared reverify eligibility preserves exact statuses and failure reasons",()=>{
 for(const failure of [undefined,"verify_unavailable","verdict: failed","verdict:","other"])
   expect(isReverifyEligible({status:"awaiting-acceptance",failure})).toBe(true);
 for(const failure of ["verify_unavailable","verdict:","verdict: failed"])
   expect(isReverifyEligible({status:"failed",failure})).toBe(true);
 for(const status of ["queued","running","retry","waiting","done","cancelled"] as const)
   expect(isReverifyEligible({status,failure:"verify_unavailable"})).toBe(false);
 for(const failure of [undefined,"other","VERDICT:","verdict","verify_unavailable_more"])
   expect(isReverifyEligible({status:"failed",failure})).toBe(false);
});
