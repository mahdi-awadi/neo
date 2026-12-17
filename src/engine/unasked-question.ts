// A worker's final message that asks the operator for something without raising an ask_operator card.
//
// The operator only sees decision cards; a question left in a report's prose is never asked. On 3 Dec
// 2026 (eticket-v3 #1850) a worker ended with "a push needs your fresh approval", "OQ1 and OQ2 are
// still unanswered by you" and "waits for your answer to Q1–Q5" — and no card, so the operator was
// told decisions were sent that never reached them. Dispatch uses this at a settled end to send ONE
// follow-up asking the worker to raise the card (or to say nothing is needed).
//
// Deliberately narrow phrasings addressed to the operator ("your approval", "do you want", "once you
// approve"): a false positive costs one extra turn, a false negative is today's behaviour.

/** Sentences that address the operator as the one who must answer or approve. */
const ASKS: readonly RegExp[] = [
  // "needs your fresh approval", "waits for your answer to Q1", "pending your decision"
  /\b(needs?|requires?|waits?(?:ing)?\s+(?:for|on)|pending|awaiting)\s+your\s+(?:[\w-]+\s+){0,2}(approval|answers?|decisions?|go-?ahead|confirmation|choice|reply|input|ok)\b/i,
  // "still unanswered by you", "open for you to decide"
  /\bunanswered\s+by\s+you\b/i,
  /\bfor\s+you\s+to\s+(decide|answer|approve|choose|confirm)\b/i,
  // "once you approve a push", "when you answer Q1"
  /\b(once|when|after|until)\s+you\s+(approve|answer|decide|confirm|choose|reply|pick|say)\b/i,
  // direct questions: "Do you want me to …?", "Should I …?", "Shall I …?", "Which … do you …?"
  /(^|[.!:\n]\s*)(do\s+you\s+want|would\s+you\s+like|should\s+i|shall\s+i|may\s+i|can\s+i)\b[^?\n]*\?/i,
  /\bwhich\b[^?\n]*\bdo\s+you\b[^?\n]*\?/i,
];

/** The first sentence of `text` that asks the operator for an answer or approval, or undefined. */
export function unaskedOperatorQuestion(text: string): string | undefined {
  if (!text) return undefined;
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const s = sentence.trim();
    if (s && ASKS.some((re) => re.test(s))) return s.replace(/^[-*>\s]+|\*+/g, "").trim();
  }
  return undefined;
}

/** The one follow-up a run gets when its final message asks the operator without a card. */
export function unaskedQuestionBrief(quote: string): string {
  return (
    `Your last message asks the operator for something: «${quote}». The operator only sees decision cards, ` +
    `so a question in a report is never asked. If you need an answer or an approval, raise each open question ` +
    `now with the ask_operator tool (a plain title, the context, and 2–5 options with your recommendation), ` +
    `then stop. If nothing is needed from the operator, reply in one line saying so.`
  );
}
