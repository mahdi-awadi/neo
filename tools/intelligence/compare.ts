/** Fixed offline comparison. A simulated provider capture does not establish native quality or cost. */
import { intelligenceFixture } from "./fixture";
import { runIntelligenceTrial, verifiedLessonCatalog } from "./trial";

using fixture = intelligenceFixture();
const started = performance.now();
const projected = await runIntelligenceTrial(fixture.host, fixture.serena, fixture.serenaResult);
if (!projected.ok || !("locations" in projected)) throw Error("Serena fixture unavailable");
// The simulated graph has three candidates. The reviewed current-source baseline follows the import
// and verifies two locations against the fixed fixture. The three candidates include a same-name decoy.
const graphCandidates = 3;
const expectedLocations = fixture.locations;
const keys = new Set(expectedLocations.map(x => JSON.stringify(x)));
const correct = projected.locations.filter(x => keys.has(JSON.stringify(x))).length;
if (correct !== expectedLocations.length || projected.locations.length !== correct) throw Error("Symbol fixture mismatch");
const serena = { source:"fixture", graph:"simulated", expected:expectedLocations.length,
  graphCandidates, baselineVerified:expectedLocations.length, trialVerified:correct,
  rejected:projected.rejected, captureBytes:Buffer.byteLength(fixture.serenaResult),
  projectionBytes:Buffer.byteLength(JSON.stringify(projected)), fixtureMs:Math.round(performance.now()-started) };

const catalog = await verifiedLessonCatalog(fixture.host, fixture.hindsight);
if (!catalog.ok) throw Error("Hindsight fixture unavailable");
const byTask = new Map(catalog.lessons.map(row => [row.taskId, row.documentId]));
const ranking = catalog.lessons.map(row => row.documentId);
const heldOut = [
  {query:"reject large imports", correct:"bounds", proposed:["bounds","routing"]},
  {query:"send receipts to the right path", correct:"routing", proposed:["bounds","routing"]},
] as const;
let baselineTop1 = 0, trialTop1 = 0, baselineTop2 = 0, trialTop2 = 0, captureBytes = 0, projectionBytes = 0;
const recallStarted = performance.now();
for (const [index, item] of heldOut.entries()) {
  const request = {...fixture.hindsight, requestId:`fixture-held-out-${index}`, query:item.query};
  const raw = fixture.recall(item.proposed.map(id => byTask.get(id)!), request);
  const result = await runIntelligenceTrial(fixture.host, request, raw);
  if (!result.ok || !result.documentIds) throw Error("Recall fixture mismatch");
  const expected = byTask.get(item.correct)!;
  // Deterministic canonical-proof order for this fixture. It is not a Qdrant or SQLite search benchmark.
  baselineTop1 += Number(ranking[0] === expected);
  baselineTop2 += Number(ranking.slice(0,2).includes(expected));
  trialTop1 += Number(result.documentIds[0] === expected);
  trialTop2 += Number(result.documentIds.slice(0,2).includes(expected));
  captureBytes += Buffer.byteLength(raw);
  projectionBytes += Buffer.byteLength(JSON.stringify(result));
}
const hindsight = { source:"fixture", queries:heldOut.length, baselineTop1, trialTop1, baselineTop2, trialTop2,
  captureBytes, projectionBytes, fixtureMs:Math.round(performance.now()-recallStarted) };
console.log(JSON.stringify({ serena, hindsight, nativeExecutions:0, modelCalls:0 }));
