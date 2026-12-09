/**
 * Fixed evaluation set for query-based model routing (used by scripts/routing-eval.mjs and
 * tests/queryRoutingModes.test.mjs). `documents` > 0 means the turn has that many retrieved or attached
 * documents in scope; `memory` marks a turn that asks about something the user said before.
 *
 * `expect` is the execution mode a careful reviewer would choose under the routing rules in the brief:
 *   FAST   one model (Qwen3.5 9B, or Phi-4 mini for extraction and short summaries), no judge:
 *          conversation, general knowledge, simple coding, simple document look-ups, memory, current info.
 *   SMART  one specialist, verified only when the task needs it: technical explanations, single-bug debugging,
 *          maths and logic (DeepSeek R1, checked by Qwen3.5), data analysis.
 *   MULTI  two specialists working independently, then one synthesis: advanced coding and technical
 *          architecture (Qwen3.5 + Qwen3 14B), multi-option technical decisions, document analysis.
 *   EXPERT up to three specialists, cross-verification and a judge: enterprise architecture only.
 * Queries 1-32 were drafted before those rules were fixed; ids 15-20, 23, 27, 29-32 were recalibrated to them
 * (simple coding and short document summaries stay on the primary model; maths and logic go to DeepSeek
 * with verification; advanced coding and technical decisions use two models).
 * `accept` lists other modes that are also defensible for a borderline query (always the same model count).
 */
export const EVAL_QUERIES = Object.freeze([
  // Simple conversations
  { id: 1, category: 'conversation', expect: 'FAST', query: 'hi' },
  { id: 2, category: 'conversation', expect: 'FAST', query: 'Thanks a lot!' },
  { id: 3, category: 'conversation', expect: 'FAST', query: 'How are you today?' },
  // General knowledge
  { id: 4, category: 'general', expect: 'FAST', query: 'What is the capital of Australia?' },
  { id: 5, category: 'general', expect: 'FAST', query: 'Who wrote the Thirukkural?' },
  { id: 6, category: 'general', expect: 'FAST', query: 'Tell me a fun fact about octopuses.' },
  { id: 7, category: 'general', expect: 'FAST', query: 'What is a load balancer?' },
  // Technical explanations
  { id: 8, category: 'technical', expect: 'SMART', query: 'Explain how DNS resolution works.' },
  { id: 9, category: 'technical', expect: 'SMART', query: 'Explain Windows virtual memory.' },
  { id: 10, category: 'technical', expect: 'SMART', query: 'How does garbage collection work in Java?' },
  // Mathematics
  { id: 11, category: 'math', expect: 'FAST', query: 'What is 15% of 240?' },
  { id: 12, category: 'math', expect: 'SMART', query: 'Solve the aptitude problem: A train 150 m long passes a pole in 15 seconds. How long will it take to cross a 300 m platform?' },
  { id: 13, category: 'math', expect: 'SMART', query: 'Find the derivative of x^3 * sin(x).' },
  { id: 14, category: 'math', expect: 'SMART', query: 'In how many ways can 5 people be seated around a round table if two specific people must not sit together?' },
  // Coding
  { id: 15, category: 'coding', expect: 'FAST', query: 'Write a Python function to reverse a string.' },
  { id: 16, category: 'coding', expect: 'FAST', accept: ['SMART'], query: 'Write a REST API endpoint in Express that returns paginated users from PostgreSQL.' },
  { id: 17, category: 'coding', expect: 'FAST', accept: ['SMART'], query: 'Explain what this regex does: ^\\d{3}-\\d{4}$' },
  // Code debugging
  { id: 18, category: 'debugging', expect: 'SMART', query: "Why does my code throw TypeError: Cannot read properties of undefined (reading 'map')?\n```js\nconst items = data.items.map(x => x.id);\n```" },
  { id: 19, category: 'debugging', expect: 'SMART', query: 'Find and fix this backend bug:\n```js\nexport function add(a, b) { return a - b; }\n```' },
  { id: 20, category: 'debugging', expect: 'MULTI', query: 'My Express server crashes with ECONNRESET when the client disconnects during streaming. Debug the root cause and fix it in the backend route, then write tests and verify the fix handles aborted requests.' },
  // Multiple comparisons
  { id: 21, category: 'comparison', expect: 'SMART', query: 'Compare REST and GraphQL.' },
  { id: 22, category: 'comparison', expect: 'MULTI', query: 'Compare three technical approaches for live dashboard updates and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events.' },
  { id: 23, category: 'comparison', expect: 'MULTI', accept: ['EXPERT'], query: 'PostgreSQL vs MongoDB vs Cassandra for a high-write IoT telemetry platform: compare consistency, scaling, cost and operations, analyse the trade-offs, and recommend one.' },
  // Enterprise architecture
  { id: 24, category: 'architecture', expect: 'EXPERT', query: 'Design an enterprise architecture for a multi-tenant SaaS billing platform: services, data model, event flow, security, scalability, disaster recovery, and a phased migration plan from our monolith.' },
  { id: 25, category: 'architecture', expect: 'EXPERT', query: 'Evaluate the trade-offs of microservices versus a modular monolith for a 40-developer fintech team, analyse operational risk, compliance implications and cost, and recommend an architecture strategy.' },
  // Document questions (documents in scope)
  { id: 26, category: 'documents', expect: 'FAST', documents: 1, query: 'What is the notice period in this contract?' },
  { id: 27, category: 'documents', expect: 'FAST', accept: ['SMART'], documents: 1, query: 'Summarize the attached report.' },
  { id: 28, category: 'documents', expect: 'MULTI', documents: 2, query: 'Compare section 3 and section 5 of the uploaded policy documents and list any contradictions.' },
  // Multi-step reasoning
  { id: 29, category: 'reasoning', expect: 'SMART', query: 'If a project has 3 phases taking 4, 6 and 5 weeks, and phase 2 can start only after phase 1 while phase 3 can run in parallel with phase 2, what is the minimum total duration? Explain step by step.' },
  { id: 30, category: 'reasoning', expect: 'SMART', accept: ['MULTI'], query: "A company's revenue grew 20% in year one and fell 10% in year two. Should it expand to a new market if the expansion costs 15% of current revenue? Analyse the risks, calculate the break-even, and recommend." },
  { id: 31, category: 'reasoning', expect: 'MULTI', query: 'Plan a 3-step rollout for migrating our authentication from sessions to JWT, then list the risks of each step and verify the plan covers token revocation.' },
  { id: 32, category: 'current', expect: 'FAST', accept: ['SMART'], query: 'What is the latest version of Node.js?' },

  // ---- added for the master brief: Tamil, RBAC, database design, RAG, memory, summaries, extraction ----
  // Tamil
  { id: 33, category: 'tamil', expect: 'FAST', query: 'வணக்கம்! எப்படி இருக்கீங்க?' },
  { id: 34, category: 'tamil', expect: 'FAST', accept: ['SMART'], query: 'இயந்திர கற்றல் என்றால் என்ன? எளிமையாக விளக்கவும்.' },
  { id: 35, category: 'tamil', expect: 'SMART', accept: ['FAST'], query: 'Explain recursion in Tamil with a simple example.' },
  { id: 36, category: 'tamil', expect: 'SMART', accept: ['FAST'], query: 'Docker container மற்றும் virtual machine இடையே உள்ள வேறுபாடு என்ன?' },
  // English
  { id: 37, category: 'english', expect: 'FAST', accept: ['SMART'], query: 'What is the difference between "affect" and "effect"?' },
  { id: 38, category: 'english', expect: 'FAST', query: 'Rewrite this sentence to sound more polite: Send me the report now.' },
  // Logic
  { id: 39, category: 'logic', expect: 'SMART', query: 'All bloops are razzies and all razzies are lazzies. Are all bloops definitely lazzies? Reason through it.' },
  { id: 40, category: 'logic', expect: 'SMART', query: 'Three boxes are labelled apples, oranges and mixed, and every label is wrong. You may take one fruit from one box. How do you relabel all three correctly? Explain step by step.' },
  { id: 41, category: 'math', expect: 'SMART', query: 'Prove that the square root of 2 is irrational.' },
  // More coding / debugging
  { id: 42, category: 'coding', expect: 'FAST', accept: ['SMART'], query: 'Write a SQL query to find the second highest salary from an employees table.' },
  { id: 43, category: 'debugging', expect: 'SMART', query: 'Fix the memory leak in this React component:\n```jsx\nuseEffect(() => { window.addEventListener("resize", onResize); }, []);\n```' },
  // Database design and RBAC
  { id: 44, category: 'database', expect: 'MULTI', query: 'Design a normalized database schema for a library management system with members, books, loans and fines, including primary keys, foreign keys and indexes.' },
  { id: 45, category: 'rbac', expect: 'FAST', query: 'What is RBAC?' },
  { id: 46, category: 'rbac', expect: 'EXPERT', query: 'Design a role-based access control architecture for a hospital platform: roles, permissions, resource hierarchy, delegation, audit logging and HIPAA compliance.' },
  { id: 47, category: 'architecture', expect: 'MULTI', query: 'Design a scalable URL shortener: API, storage, caching strategy and analytics.' },
  { id: 48, category: 'architecture', expect: 'EXPERT', query: 'Propose an organisation-wide data governance architecture covering data lineage, access control, retention, GDPR compliance and a rollout plan across 12 business units.' },
  // RAG / document retrieval
  { id: 49, category: 'rag', expect: 'FAST', documents: 1, query: 'According to the uploaded handbook, how many paid leave days do employees get?' },
  { id: 50, category: 'rag', expect: 'FAST', documents: 1, query: 'Which clause in the uploaded agreement covers termination for convenience?' },
  { id: 51, category: 'rag', expect: 'MULTI', accept: ['SMART'], documents: 1, query: 'Analyse the cash-flow section of the uploaded financial statement and identify the main liquidity risks.' },
  // Memory retrieval
  { id: 52, category: 'memory', expect: 'FAST', memory: true, query: 'What did I tell you earlier about my project deadline?' },
  { id: 53, category: 'memory', expect: 'FAST', memory: true, query: 'Do you remember my favourite programming language?' },
  // Summarisation and extraction (lightweight worker)
  { id: 54, category: 'summary', expect: 'FAST', query: 'Summarize in two sentences: The committee met on Monday to review the budget. Spending on travel rose 12% while training fell. The chair asked each department to submit revised plans by Friday, and the next meeting will decide on the hiring freeze.' },
  { id: 55, category: 'extraction', expect: 'FAST', query: 'Extract all email addresses from this text: contact ravi@example.com for sales, priya@example.org for support, or the desk at help@example.net.' },
  { id: 56, category: 'extraction', expect: 'FAST', query: 'Convert this list into JSON: name Ravi age 30; name Priya age 28; name Arun age 35.' },
  // Multi-step tasks and data
  { id: 57, category: 'multistep', expect: 'SMART', accept: ['FAST'], query: 'Create a 4-week study plan for learning Kubernetes, list one resource for each week, and suggest a final project.' },
  { id: 58, category: 'data', expect: 'SMART', query: 'Monthly sales were Jan 120, Feb 135, Mar 90, Apr 160. Calculate the month-over-month growth rates, identify the anomaly, and estimate May.' },
  { id: 59, category: 'technical', expect: 'SMART', query: 'Explain how the TLS handshake works.' },
  { id: 60, category: 'comparison', expect: 'SMART', accept: ['FAST'], query: 'Which is faster, Python or C, and why?' },
]);

/** Roles a query in this category may use for generation; used by the tests to check model choice. */
export const CATEGORY_ROLE_HINTS = Object.freeze({
  extraction: ['light_model', 'primary_model'],
  summary: ['light_model', 'primary_model'],
  math: ['reasoning_model', 'primary_model'],
  logic: ['reasoning_model', 'primary_model'],
});
