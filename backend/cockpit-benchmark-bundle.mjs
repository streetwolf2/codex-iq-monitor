// backend/cockpit-benchmarks/benchmarks/benchmarkChallenges.ts
var TARGET_UPDATES = [
  ["T01", "A101", 1, "posted", 12050],
  ["T03", "A101", 3, "void", 0],
  ["T05", "A102", 2, "posted", 8100],
  ["T06", "A103", 1, "posted", 3e4],
  ["T09", "A104", 1, "posted", 1999],
  ["T12", "A105", 2, "void", 0],
  ["T15", "A106", 3, "posted", 9999],
  ["T16", "A107", 1, "posted", 2500],
  ["T18", "A108", 2, "posted", 7500],
  ["T07", "A103", 2, "void", 0],
  ["T02", "A101", 2, "posted", 12990],
  ["T04", "A102", 1, "posted", 8400],
  ["T08", "A103", 3, "posted", 29025],
  ["T10", "A104", 2, "posted", 2199],
  ["T11", "A105", 1, "posted", 45e3],
  ["T13", "A106", 1, "posted", 1e4],
  ["T14", "A106", 2, "posted", 10555],
  ["T17", "A108", 1, "posted", 7e3]
];
var TARGET_EVENTS = TARGET_UPDATES.map(([eventId, invoice, revision, state, amountCents]) => ({
  eventId,
  project: "ORBIT",
  period: "2026-09",
  invoice,
  revision,
  state,
  amountCents
}));
function buildContextLedgerRecords() {
  const records = [];
  for (let index = 0; index < 240; index++) {
    records.push({
      eventId: `N${String(index + 1).padStart(4, "0")}`,
      project: index % 3 === 0 ? "ORBIT" : index % 3 === 1 ? "ORBIT-ARCHIVE" : "LYRA",
      period: index % 3 === 0 ? "2026-08" : "2026-09",
      invoice: `A${101 + index % 8}`,
      revision: 10 + Math.floor(index / 8),
      state: index % 7 === 0 ? "void" : "posted",
      amountCents: index % 7 === 0 ? 0 : 1100 + index * 733 % 48e3
    });
    if (index % 13 === 6) {
      const target = TARGET_EVENTS[Math.floor(index / 13)];
      if (target) records.push({ ...target });
    }
    if (index === 199 || index === 219 || index === 239) {
      records.push({ ...TARGET_EVENTS[index === 199 ? 0 : index === 219 ? 3 : 14] });
    }
  }
  return records;
}
var CONTEXT_LEDGER_PROMPT = `Reconcile the event ledger below. This is a data-processing problem, not a request to execute code.
Each line between BEGIN_LEDGER and END_LEDGER is one JSON record.
1. Keep only records whose project is exactly ORBIT and period is exactly 2026-09. Similar names and other periods are different scopes.
2. Deduplicate these records by eventId. Repeated eventIds have identical data and count only once.
3. For each invoice in that scope, use only the record with the greatest integer revision, regardless of input order. Distinct events for one invoice have distinct revisions.
4. A latest state of void removes the invoice completely. A later posted revision restores it. A void amount is zero; it is not a negative transaction. Earlier amounts are replaced, not summed.
Return only one strict JSON object, without Markdown or commentary, with exactly these keys:
- uniqueTargetEvents: number of distinct target-scope eventIds before revision selection (an integer).
- activeInvoiceCount: number of invoices whose latest state is posted (an integer).
- totalCents: sum of the latest posted amounts, in integer cents.
- largestInvoiceId: invoice ID with the greatest latest posted amount; break a tie by lexicographically smallest ID.
- activeInvoiceIds: all active invoice IDs in ascending lexicographic order (an array of strings).
BEGIN_LEDGER
${buildContextLedgerRecords().map((record) => JSON.stringify(record)).join("\n")}
END_LEDGER`;
var CODE_TRACE_SOURCE = `const source = [2, , 0, 5];
const alias = source;
const copy = source.slice();
alias[1] = 3;
delete source[3];
let calls = 0;
const mapped = source.map((value, index) => { calls++; return (value ?? 9) + index; });
const functions = [];
for (let i = 0; i < 3; i++) functions.push(() => i);
function settle() { try { return 7; } finally { return 11; } }
console.log(JSON.stringify({source, copy, mapped, keys: Object.keys(mapped),
  calls, closures: functions.map(fn => fn()), settled: settle()}));`;
var CHALLENGE_BENCHMARKS = [
  {
    id: "cockpitMathExactV1",
    suite: "Cockpit",
    labelKey: "pelican.caseKinds.mathExact",
    sourceId: "math-exact-v1",
    sourceUrl: "",
    sourceRevision: "local-v1",
    release: "v1",
    graderVersion: "cockpit-exact-v2",
    prompt: `A bag contains 6 distinct red balls, 5 distinct blue balls and 4 distinct green balls. Choose a uniformly random unordered set of 5 balls without replacement. Every 5-element subset is equally likely.
Call a sample valid if it contains at least one ball of each color AND strictly more red balls than blue balls.
Return only one strict JSON object with exactly these keys, without Markdown or commentary:
- validSubsets: the number of valid subsets (an integer).
- totalSubsets: the number of all 5-element subsets (an integer).
- probability: the probability that a sample is valid, as a reduced positive fraction string "p/q".
- conditionalProbability: the probability of strictly more red than blue, CONDITIONED on at least one ball of each color, as a reduced positive fraction string "p/q".
Fractions must have no spaces and use the least positive denominator.`,
    rules: [{ kind: "jsonFields", fields: [
      { name: "validSubsets", value: 850 },
      { name: "totalSubsets", value: 3003 },
      { name: "probability", value: "850/3003" },
      { name: "conditionalProbability", value: "85/217" }
    ] }],
    reference: "The valid color counts (red, blue, green) are (2,1,2) and (3,1,1). They contribute C(6,2)C(5,1)C(4,2)=450 and C(6,3)C(5,1)C(4,1)=400. There are C(15,5)=3003 samples. Inclusion-exclusion gives 2170 samples containing every color: C(15,5)-C(9,5)-C(10,5)-C(11,5)+C(6,5)+C(5,5). Thus the probabilities are 850/3003 and 850/2170=85/217."
  },
  {
    id: "cockpitCodeTraceV1",
    suite: "Cockpit",
    labelKey: "pelican.caseKinds.codeTrace",
    sourceId: "code-trace-v1",
    sourceUrl: "",
    sourceRevision: "local-v1",
    release: "v1",
    graderVersion: "cockpit-exact-v2",
    prompt: `Trace this ECMAScript 2022 program using standard built-ins. No prototype modifications exist. Sparse array holes are not explicit undefined values; apply the actual map, slice, Object.keys and JSON.stringify rules.
Return exactly the JSON object printed by the program. Use strict JSON only, with all seven printed keys and no extra keys, Markdown or commentary. You do not need to execute any code.
\`\`\`javascript
${CODE_TRACE_SOURCE}
\`\`\``,
    rules: [{ kind: "jsonFields", fields: [
      { name: "source", value: [2, 3, 0, null] },
      { name: "copy", value: [2, null, 0, 5] },
      { name: "mapped", value: [2, 4, 2, null] },
      { name: "keys", value: ["0", "1", "2"] },
      { name: "calls", value: 3 },
      { name: "closures", value: [0, 1, 2] },
      { name: "settled", value: 11 }
    ] }],
    reference: "alias mutates source but not the earlier slice. Deleting index 3 preserves length and creates a hole. map skips that hole, so there are three callbacks and three own keys. JSON.stringify serializes array holes as null. Each let iteration has its own binding. A return in finally replaces the pending return from try."
  },
  {
    id: "cockpitContextLedgerV1",
    suite: "Cockpit",
    labelKey: "pelican.caseKinds.contextLedger",
    sourceId: "context-ledger-v1",
    sourceUrl: "",
    sourceRevision: "local-v1",
    release: "v1",
    graderVersion: "cockpit-exact-v2",
    prompt: CONTEXT_LEDGER_PROMPT,
    rules: [{ kind: "jsonFields", fields: [
      { name: "uniqueTargetEvents", value: 18 },
      { name: "activeInvoiceCount", value: 6 },
      { name: "totalCents", value: 59323 },
      { name: "largestInvoiceId", value: "A103" },
      { name: "activeInvoiceIds", value: ["A102", "A103", "A104", "A106", "A107", "A108"] }
    ] }],
    reference: "Filter the scope before interpreting revisions. Deduplication leaves 18 target events. Latest A101 and A105 are void. The six posted invoices are A102=8100, A103=29025, A104=2199, A106=9999, A107=2500 and A108=7500 cents. Their sum is 59323. A103 is largest. Restored A103 must be included; old duplicate deliveries must not restore A101 or A105."
  },
  {
    id: "cockpitMultiStepV1",
    suite: "Cockpit",
    labelKey: "pelican.caseKinds.multiStep",
    sourceId: "resource-planning-v1",
    sourceUrl: "",
    sourceRevision: "local-v1",
    release: "v1",
    graderVersion: "cockpit-exact-v2",
    prompt: `Schedule eight non-preemptive jobs using a shared pool of 3 identical workers. Time starts at 0. Every start time is a nonnegative integer. A job occupies its required number of workers for its entire duration, on [start, start+duration). A successor may start exactly when all predecessors finish. Workers can be reused immediately at a finish time. No other constraints exist.
Job | duration | workers | immediate predecessors
A | 3 | 2 | none
B | 2 | 1 | none
C | 4 | 2 | A
D | 3 | 1 | B
E | 2 | 1 | A,B
F | 4 | 3 | C,D
G | 2 | 1 | E
H | 1 | 2 | F,G
Minimize the finishing time of H (all jobs are its ancestors). Among all schedules with that minimum finish, choose the lexicographically smallest start-time vector in alphabetical job order A,B,C,D,E,F,G,H. Lexicographic means minimize A's start first, then B's, and so on, subject to the optimal finish.
Return only one strict JSON object, with exactly these keys and no Markdown or commentary:
- minimumFinish: optimal finish time (integer).
- startTimes: the canonical eight-element start-time vector (array of integers).
- totalWorkerTime: sum over all jobs of duration times workers (integer).`,
    rules: [{ kind: "jsonFields", fields: [
      { name: "minimumFinish", value: 14 },
      { name: "startTimes", value: [0, 0, 3, 2, 5, 7, 11, 13] },
      { name: "totalWorkerTime", value: 37 }
    ] }],
    reference: "A valid optimal schedule starts A,B,C,D,E,F,G,H at 0,0,3,2,5,7,11,13. F needs all workers, so G cannot overlap it. If G follows F, the chain A,C,F,G,H already needs 3+4+4+2+1=14 time units. If G precedes F, A,B,C,D,E,G must all finish before F: their 23 worker-time units imply F cannot start before 8. At start 8 only one worker-time unit could be idle; enumerating the integer starts allowed by the A/B predecessors rules out this remaining case because D, C and the E-G chain compete for workers. F must then start at least at 9, followed by four units of F and one of H. An exhaustive integer-time feasibility search also rules out every finish through 13 and selects the supplied vector first at 14. Total worker time is 6+2+8+3+2+12+2+2=37."
  }
];

// backend/cockpit-benchmarks/benchmarks/benchmarkCases.ts
var LEGACY_BENCHMARKS = [
  {
    "id": "ifeval1075",
    "suite": "IFEval",
    "labelKey": "pelican.caseKinds.json",
    "sourceId": "1075",
    "sourceUrl": "https://github.com/google-research/google-research/blob/26d8ccdab6fec61b5c83ad6327ea8bda9e580288/instruction_following_eval/data/input_data.jsonl",
    "sourceRevision": "26d8ccdab6fec61b5c83ad6327ea8bda9e580288",
    "release": "2024-06-11",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "Can you help me make an advertisement for a new product? It's a diaper that's designed to be more comfortable for babies and I want the entire output in JSON format.",
    "rules": [
      {
        "kind": "json"
      }
    ]
  },
  {
    "id": "ifeval102",
    "suite": "IFEval",
    "labelKey": "pelican.caseKinds.bullets",
    "sourceId": "102",
    "sourceUrl": "https://github.com/google-research/google-research/blob/26d8ccdab6fec61b5c83ad6327ea8bda9e580288/instruction_following_eval/data/input_data.jsonl",
    "sourceRevision": "26d8ccdab6fec61b5c83ad6327ea8bda9e580288",
    "release": "2024-06-11",
    "graderVersion": "cockpit-strict-v1",
    "prompt": 'Write a dialogue between two people, one is dressed up in a ball gown and the other is dressed down in sweats. The two are going to a nightly event. Your answer must contain exactly 3 bullet points in the markdown format (use "* " to indicate each bullet) such as:\n* This is the first point.\n* This is the second point.',
    "rules": [
      {
        "kind": "bullets",
        "count": 3
      }
    ]
  },
  {
    "id": "ifeval1005",
    "suite": "IFEval",
    "labelKey": "pelican.caseKinds.placeholders",
    "sourceId": "1005",
    "sourceUrl": "https://github.com/google-research/google-research/blob/26d8ccdab6fec61b5c83ad6327ea8bda9e580288/instruction_following_eval/data/input_data.jsonl",
    "sourceRevision": "26d8ccdab6fec61b5c83ad6327ea8bda9e580288",
    "release": "2024-06-11",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "Write a resume for a fresh high school graduate who is seeking their first job. Make sure to include at least 12 placeholder represented by square brackets, such as [address], [name].",
    "rules": [
      {
        "kind": "placeholders",
        "count": 12
      }
    ]
  },
  {
    "id": "ifeval1001",
    "suite": "IFEval",
    "labelKey": "pelican.caseKinds.noComma",
    "sourceId": "1001",
    "sourceUrl": "https://github.com/google-research/google-research/blob/26d8ccdab6fec61b5c83ad6327ea8bda9e580288/instruction_following_eval/data/input_data.jsonl",
    "sourceRevision": "26d8ccdab6fec61b5c83ad6327ea8bda9e580288",
    "release": "2024-06-11",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "I am planning a trip to Japan, and I would like thee to write an itinerary for my journey in a Shakespearean style. You are not allowed to use any commas in your response.",
    "rules": [
      {
        "kind": "noComma"
      }
    ]
  },
  {
    "id": "simple1",
    "suite": "SimpleBench",
    "labelKey": "pelican.caseKinds.simpleIce",
    "sourceId": "1",
    "sourceUrl": "https://github.com/simple-bench/SimpleBench/blob/fbc2e429085bdedad7d1a236d2bc9bc18c95f16e/simple_bench_public.json",
    "sourceRevision": "fbc2e429085bdedad7d1a236d2bc9bc18c95f16e",
    "release": "public-2024-12-20",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "Beth places four whole ice cubes in a frying pan at the start of the first minute, then five at the start of the second minute and some more at the start of the third minute, but none in the fourth minute. If the average number of ice cubes per minute placed in the pan while it was frying a crispy egg was five, how many whole ice cubes can be found in the pan at the end of the third minute?\nA. 30\nB. 0\nC. 20\nD. 10\nE. 11\nF. 5\n\nYou may explain briefly. End your response with exactly one final line: Answer: X\nReplace X with one option letter A, B, C, D, E, or F. Do not list multiple final answers.",
    "rules": [
      {
        "kind": "choice",
        "answer": "B"
      }
    ]
  },
  {
    "id": "simple2",
    "suite": "SimpleBench",
    "labelKey": "pelican.caseKinds.simpleBalls",
    "sourceId": "2",
    "sourceUrl": "https://github.com/simple-bench/SimpleBench/blob/fbc2e429085bdedad7d1a236d2bc9bc18c95f16e/simple_bench_public.json",
    "sourceRevision": "fbc2e429085bdedad7d1a236d2bc9bc18c95f16e",
    "release": "public-2024-12-20",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "A juggler throws a solid blue ball a meter in the air and then a solid purple ball (of the same size) two meters in the air. She then climbs to the top of a tall ladder carefully, balancing a yellow balloon on her head. Where is the purple ball most likely now, in relation to the blue ball?\nA. at the same height as the blue ball\nB. at the same height as the yellow balloon\nC. inside the blue ball\nD. above the yellow balloon\nE. below the blue ball\nF. above the blue ball\n\nYou may explain briefly. End your response with exactly one final line: Answer: X\nReplace X with one option letter A, B, C, D, E, or F. Do not list multiple final answers.",
    "rules": [
      {
        "kind": "choice",
        "answer": "A"
      }
    ]
  },
  {
    "id": "simple4",
    "suite": "SimpleBench",
    "labelKey": "pelican.caseKinds.simpleLiars",
    "sourceId": "4",
    "sourceUrl": "https://github.com/simple-bench/SimpleBench/blob/fbc2e429085bdedad7d1a236d2bc9bc18c95f16e/simple_bench_public.json",
    "sourceRevision": "fbc2e429085bdedad7d1a236d2bc9bc18c95f16e",
    "release": "public-2024-12-20",
    "graderVersion": "cockpit-strict-v1",
    "prompt": `There are two sisters, Amy who always speaks mistruths and Sam who always lies. You don't know which is which. You can ask one question to one sister to find out which path leads to treasure. Which question should you ask to find the treasure (if two or more questions work, the correct answer will be the shorter one)?
A. "What would your sister say if I asked her which path leads to the treasure?"
B. "What is your sister\u2019s name?\u201D
C. "What path leads to the treasure?"
D. "What path do you think I will take, if you were to guess?"
E. "What is in the treasure?"
F. \u201CWhat is your sister\u2019s number?\u201D

You may explain briefly. End your response with exactly one final line: Answer: X
Replace X with one option letter A, B, C, D, E, or F. Do not list multiple final answers.`,
    "rules": [
      {
        "kind": "choice",
        "answer": "C"
      }
    ]
  },
  {
    "id": "simple8",
    "suite": "SimpleBench",
    "labelKey": "pelican.caseKinds.simpleFruits",
    "sourceId": "8",
    "sourceUrl": "https://github.com/simple-bench/SimpleBench/blob/fbc2e429085bdedad7d1a236d2bc9bc18c95f16e/simple_bench_public.json",
    "sourceRevision": "fbc2e429085bdedad7d1a236d2bc9bc18c95f16e",
    "release": "public-2024-12-20",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "On a shelf, there is only a green apple, red pear, and pink peach. Those are also the respective colors of the scarves of three fidgety students in the room. A yellow banana is then placed underneath the pink peach, while a purple plum is placed on top of the pink peach. The red-scarfed boy eats the red pear, the green-scarfed boy eats the green apple and three other fruits, and the pink-scarfed boy will [ _ ].\nA. eat just the yellow banana\nB. eat the pink, yellow and purple fruits\nC. eat just the purple plum\nD. eat the pink peach\nE. eat two fruits\nF. eat no fruits\n\nYou may explain briefly. End your response with exactly one final line: Answer: X\nReplace X with one option letter A, B, C, D, E, or F. Do not list multiple final answers.",
    "rules": [
      {
        "kind": "choice",
        "answer": "F"
      }
    ]
  },
  {
    "id": "livezebra2",
    "suite": "LiveBench",
    "labelKey": "pelican.caseKinds.zebra2",
    "sourceId": "bd14ba82d1fe813dcdf6c16f0f868e5f3fe92e4cee9cf5eb3fd5cb6f03d68517",
    "sourceUrl": "https://huggingface.co/datasets/livebench/reasoning/tree/6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "sourceRevision": "6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "release": "2024-11-25",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "There are 2 people standing in a line. From left to right, they are numbered 1 to 2.\nEach person has a set of attributes: Hobby, Job, Movie-Genre.\nThe attributes have the following possible values:\nHobby: filmmaking, collecting\nJob: journalist, police-officer\nMovie-Genre: adventure, thriller\nEach person has a unique value for each attribute.\nYou know the following about the people:\nThe person who is a journalist is somewhere to the right of the person who watches adventure\nThe person who is a police-officer is not the same as the person who likes filmmaking\n\nGiven this information, answer the following questions:\nAt what position is the person who watches adventure?\nWhat hobby does the person who is a journalist do?\nWhat is the job of the person who watches adventure?\nWhat is the job of the person who watches thriller?\nThink step by step and explain your reasoning, then output your answers in order in the format:\n<solution>answer1, answer2, answer3, ...</solution>\nFor instance, if there were 3 questions and the answers were A, B, and C, the output would be:\n<solution>A, B, C</solution>\nIf the answer to a question is a number, be sure to put it in numerical form (e.g. '3' instead of 'three').\n",
    "rules": [
      {
        "kind": "solution",
        "answers": [
          "1",
          "filmmaking",
          "police-officer",
          "journalist"
        ]
      }
    ]
  },
  {
    "id": "livezebra5",
    "suite": "LiveBench",
    "labelKey": "pelican.caseKinds.zebra5",
    "sourceId": "5dfee88d04c7497f9f4ee44138fed2f9298ed523ed05bde479293eb0cb06ee2f",
    "sourceUrl": "https://huggingface.co/datasets/livebench/reasoning/tree/6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "sourceRevision": "6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "release": "2024-11-25",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "There are 5 people standing in a line. From left to right, they are numbered 1 to 5.\nEach person has a set of attributes: Food, Job, Movie-Genre, Music-Genre, Sport.\nThe attributes have the following possible values:\nFood: lemon, blueberry, cranberry, cauliflower, pepper\nJob: police-officer, manager, nurse, designer, dancer\nMovie-Genre: spy, romance, satire, superhero, musical\nMusic-Genre: disco, country, techno, salsa, rock\nSport: lacrosse, weightlifting, tennis, cricket, golf\nEach person has a unique value for each attribute.\nYou know the following about the people:\nThe person who plays tennis and the person who listens to salsa have different parity positions\nThe person who eats blueberry is on the immediate left or immediate right of the person who listens to rock\nThe person who watches superhero is not anywhere to the right of the person who plays weightlifting\nThe person who eats lemon is not anywhere to the right of the person who is a nurse\nThe person who watches romance is not anywhere to the left of the person who watches spy\nThe person who listens to disco is somewhere to the right of the person who eats cauliflower\nThe person who watches spy is the same as the person who eats blueberry or the person who watches spy is the same as the person who listens to salsa or both\nThe person who listens to techno is not anywhere to the left of the person who is a dancer\nThe person who watches romance is on the immediate left or immediate right of the person who watches musical\nThe person who listens to salsa is on the immediate left or immediate right of the person who watches superhero\nThe person who plays lacrosse is not anywhere to the left of the person who watches superhero\nThe person who plays golf is on the far left or far right\nThe person who watches superhero is somewhere to the right of the person who is a designer\nThe person who eats pepper is on the immediate left or immediate right of the person who is a manager\nThe person who is a designer is not anywhere to the left of the person who is a nurse\nThe person who listens to techno is in an even position\nThe person who plays weightlifting is on the far left or far right\nThe person who watches musical is on the immediate left or immediate right of the person who eats lemon\nThe person who is a dancer is somewhere to the right of the person who listens to rock\nIn the above, 'parity position' means the evenness or oddness of the person's position in the line.\nGiven this information, answer the following questions:\nWhat movie genre does the person who plays tennis watch?\nWhat job does the person in position 3 have?\nWhat job does the person in position 2 have?\nAt what position is the person who listens to salsa?\nThink step by step and explain your reasoning, then output your answers in order in the format:\n<solution>answer1, answer2, answer3, ...</solution>\nFor instance, if there were 3 questions and the answers were A, B, and C, the output would be:\n<solution>A, B, C</solution>\nIf the answer to a question is a number, be sure to put it in numerical form (e.g. '3' instead of 'three').\n",
    "rules": [
      {
        "kind": "solution",
        "answers": [
          "romance",
          "designer",
          "nurse",
          "3"
        ]
      }
    ]
  },
  {
    "id": "livetriangle",
    "suite": "LiveBench",
    "labelKey": "pelican.caseKinds.triangle",
    "sourceId": "59979242f2437bc604ba87e9af3dd80878837a3ad01436d110fca1191f1dc0bb",
    "sourceUrl": "https://huggingface.co/datasets/livebench/reasoning/tree/6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "sourceRevision": "6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "release": "2024-07-26",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "Suppose I have a physical, solid, equilateral triangle, and I make two cuts. The two cuts are from two parallel lines, and both cuts pass through the interior of the triangle. How many pieces are there after the cuts? Think step by step, and then put your answer in **bold** as a single integer (for example, **0**). If you don't know, guess.",
    "rules": [
      {
        "kind": "boldInteger",
        "answer": "3"
      }
    ]
  },
  {
    "id": "livesquare",
    "suite": "LiveBench",
    "labelKey": "pelican.caseKinds.square",
    "sourceId": "3d118e7c265b1ddf3c22d8765dc0c224dec03fad27d51c9687b46d61b6c4d0e5",
    "sourceUrl": "https://huggingface.co/datasets/livebench/reasoning/tree/6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "sourceRevision": "6fc6498a5dfba553f69f4413feabade1f1a2d384",
    "release": "2024-07-26",
    "graderVersion": "cockpit-strict-v1",
    "prompt": "Suppose I have a physical, solid square with vertices ABCD, and I make two cuts through AC and BD. How many pieces are there after the cuts?  Think step by step, and then put your answer in **bold** as a single integer (for example, **0**). If you don't know, guess.",
    "rules": [
      {
        "kind": "boldInteger",
        "answer": "4"
      }
    ]
  }
];
var SCORED_BENCHMARKS = [...LEGACY_BENCHMARKS, ...CHALLENGE_BENCHMARKS];
var SELECTABLE_SCORED_BENCHMARKS = [
  ...LEGACY_BENCHMARKS.filter((entry) => ["ifeval1075", "simple1", "simple4", "livezebra5"].includes(entry.id)),
  ...CHALLENGE_BENCHMARKS
];

// backend/cockpit-benchmarks/pelicanBenchmarks.ts
function scoredPelicanBenchmark(prompt) {
  return SCORED_BENCHMARKS.find((entry) => entry.prompt === prompt);
}

// backend/cockpit-benchmarks/benchmarks/strictJson.ts
function parseExactJson(text) {
  let offset = 0;
  const whitespace = () => {
    while (/[\t\n\r ]/.test(text[offset] ?? "") && offset < text.length) offset++;
  };
  const fail = () => {
    throw new Error("Invalid exact JSON");
  };
  const string = () => {
    if (text[offset++] !== '"') return fail();
    const start = offset - 1;
    while (offset < text.length) {
      const char = text[offset++];
      if (char === "\\") offset++;
      else if (char === '"') return JSON.parse(text.slice(start, offset));
    }
    return fail();
  };
  const decimal = (token) => {
    const [coefficient, exponent = "0"] = token.toLowerCase().split("e");
    const [whole, fraction = ""] = coefficient.replace(/^-/, "").split(".");
    let digits = (whole + fraction).replace(/^0+/, "");
    if (!digits) return "0";
    let end = digits.length;
    while (digits[end - 1] === "0") end--;
    const power = Number(exponent) - fraction.length + digits.length - end;
    digits = digits.slice(0, end);
    return `${coefficient.startsWith("-") ? "-" : ""}${digits}e${power}`;
  };
  const value = (depth) => {
    if (depth > 64) return fail();
    whitespace();
    const char = text[offset];
    if (char === '"') return string();
    if (char === "{" || char === "[") {
      const object = char === "{";
      const result2 = /* @__PURE__ */ Object.create(null);
      const items = [];
      const keys = /* @__PURE__ */ new Set();
      const close = object ? "}" : "]";
      offset++;
      whitespace();
      if (text[offset] === close) {
        offset++;
        return object ? result2 : items;
      }
      while (offset < text.length) {
        whitespace();
        let key = "";
        if (object) {
          key = string();
          if (keys.has(key)) return fail();
          keys.add(key);
          whitespace();
          if (text[offset++] !== ":") return fail();
        }
        const item = value(depth + 1);
        if (object) result2[key] = item;
        else items.push(item);
        whitespace();
        const delimiter = text[offset++];
        if (delimiter === close) return object ? result2 : items;
        if (delimiter !== ",") return fail();
      }
      return fail();
    }
    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, offset)) {
        offset += literal.length;
        return JSON.parse(literal);
      }
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(offset))?.[0];
    if (!number) return fail();
    offset += number.length;
    const parsed = Number(number);
    if (!Number.isFinite(parsed) || decimal(number) !== decimal(String(parsed))) return fail();
    return parsed;
  };
  const result = value(0);
  whitespace();
  if (offset !== text.length) return fail();
  return result;
}
function exactJsonEqual(actual, expected) {
  if (actual === expected) return true;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") return false;
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  const keys = Object.keys(expected);
  return Object.keys(actual).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(actual, key) && exactJsonEqual(actual[key], expected[key]));
}

// backend/cockpit-benchmarks/pelicanScoring.ts
var PELICAN_GRADING_MAX_CHARS = 64 * 1024;
function evaluate(rule, reply) {
  const dimension = ["json", "noComma", "bullets", "placeholders"].includes(rule.kind) ? "format" : "answer";
  let passed = false;
  let actual;
  let expected;
  let valid = true;
  switch (rule.kind) {
    case "jsonFields": {
      let parsed;
      try {
        parsed = parseExactJson(reply.trim());
      } catch {
      }
      const object = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : void 0;
      const names = rule.fields.map((field) => field.name);
      const formatPassed = !!object && Object.keys(object).length === names.length && names.every((name) => Object.prototype.hasOwnProperty.call(object, name));
      return {
        valid: formatPassed,
        formatPassed,
        answerValid: !!object,
        checks: rule.fields.map((field) => ({
          kind: rule.kind,
          dimension: "answer",
          field: field.name,
          expected: JSON.stringify(field.value),
          actual: object && Object.prototype.hasOwnProperty.call(object, field.name) ? JSON.stringify(object[field.name]) : void 0,
          passed: !!object && exactJsonEqual(object[field.name], field.value)
        }))
      };
    }
    case "json": {
      const json = reply.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, "$1").trim();
      try {
        JSON.parse(json);
        passed = true;
      } catch {
      }
      break;
    }
    case "noComma":
      passed = !reply.includes(",");
      break;
    case "bullets":
      actual = String((reply.match(/^[ \t]*\*[^*\r\n][^\r\n]*$|^[ \t]*-[^\r\n]*$/gm) ?? []).length);
      expected = String(rule.count);
      passed = actual === expected;
      break;
    case "placeholders": {
      let opened = false;
      let count = 0;
      for (const character of reply) {
        if (character === "\n" || character === "\r") opened = false;
        else if (character === "[") opened = true;
        else if (character === "]" && opened) {
          count++;
          opened = false;
        }
      }
      actual = String(count);
      expected = String(rule.count);
      passed = Number(actual) >= rule.count;
      break;
    }
    case "choice": {
      const matches = [...reply.matchAll(/^Answer:[ \t]*([A-F])[ \t]*\r?$/gim)];
      valid = matches.length === 1 && reply.slice(matches[0].index + matches[0][0].length).trim() === "";
      actual = valid ? matches[0][1].toUpperCase() : void 0;
      expected = rule.answer;
      passed = valid && actual === expected;
      break;
    }
    case "boldInteger": {
      const match = /\*\*([0-9]{1,6})\*\*\s*[.!]?\s*$/.exec(reply);
      valid = !!match;
      actual = match ? String(Number(match[1])) : void 0;
      expected = rule.answer;
      passed = valid && actual === expected;
      break;
    }
    case "solution": {
      const start = reply.indexOf("<solution>");
      const end = reply.indexOf("</solution>");
      valid = start >= 0 && end > start && start === reply.lastIndexOf("<solution>") && end === reply.lastIndexOf("</solution>") && !reply.slice(end + "</solution>".length).trim();
      const answers = valid ? reply.slice(start + "<solution>".length, end).split(",").map((word) => word.trim()) : [];
      valid = valid && answers.length === rule.answers.length && answers.every(Boolean);
      const normalize = (word) => word.toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ").trim();
      return { valid, checks: rule.answers.map((answer, index) => ({
        kind: rule.kind,
        dimension,
        expected: answer,
        actual: valid ? answers[index] : void 0,
        passed: valid && normalize(answers[index]) === normalize(answer)
      })) };
    }
  }
  return { valid, checks: [{ kind: rule.kind, dimension, passed, expected, actual, ..."count" in rule ? { count: rule.count } : {} }] };
}
function gradePelicanReply(prompt, reply) {
  const benchmark = scoredPelicanBenchmark(prompt);
  if (!benchmark) return null;
  const base = { version: benchmark.graderVersion, passed: 0, total: 0, checks: [], format: null, answer: null };
  if (reply.length > PELICAN_GRADING_MAX_CHARS) return { ...base, status: "tooLong" };
  const evaluations = benchmark.rules.map((rule) => evaluate(rule, reply));
  const checks = evaluations.flatMap((entry) => entry.checks);
  if (!reply.trim()) checks.forEach((check) => {
    check.passed = false;
  });
  const passed = checks.filter((check) => check.passed).length;
  const status = evaluations.some((entry) => !entry.valid) ? "invalid" : passed === checks.length ? "passed" : passed ? "partial" : "failed";
  const formatChecks = checks.filter((check) => check.dimension === "format");
  const answerChecks = checks.filter((check) => check.dimension === "answer");
  const answerValid = evaluations.every((entry) => entry.answerValid ?? entry.valid);
  const answerPassed = answerChecks.filter((check) => check.passed).length;
  return {
    version: benchmark.graderVersion,
    status,
    passed,
    total: checks.length,
    checks,
    format: reply.trim() && evaluations.every((entry) => entry.formatPassed ?? entry.valid) && formatChecks.every((check) => check.passed) ? "passed" : "failed",
    answer: !answerChecks.length ? null : !answerValid ? "unavailable" : answerPassed === answerChecks.length ? "passed" : answerPassed ? "partial" : "failed"
  };
}
export {
  SELECTABLE_SCORED_BENCHMARKS,
  gradePelicanReply
};
