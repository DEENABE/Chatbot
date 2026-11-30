// Focused copy ("add all the skills from resume.pdf point by point"), answer export from a
// frustrated message, and the guard against "document created" replies without a file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanSpec, verifySections, wantsFocusedCopy, focusedMarkdown } from '../src/docintel/focused.js';
import { routeAnswerExport } from '../src/docintel/agent.js';
import * as focused from '../src/docintel/focused.js';
import { claimsFileWithoutLink } from '../src/routes/chat.js';

// PDF text read in column order, as the resume parser returns it.
const RESUME = `TECHNICAL SKILLS
React.js, HTML5, Tailwind CSS, CSS3, JavaScript
Frontend
(ES6+), Redux
Node.js, Express.js, RESTful APIs, Middleware
Backend
Architecture, MVC, RBAC
Tools & Version Control   Git, GitHub, Postman, Vercel, Render, Electron`;

test('requests for a specific part are focused copies; summaries are not', () => {
  for (const m of [
    'create a pdf document and add all the skillset from Deenathayalan_S.pdf',
    'create a doc file and add the skills only point by point.',
    'hey insert skills from Summary-Deenathayalan_S.pdf to Skills Inventory.pdf',
    'list the projects from my resume',
  ])
    assert.ok(wantsFocusedCopy(m), m);
  for (const m of ['summarize Deenathayalan_S.pdf', 'explain this document as a pdf', 'create a report on the resume'])
    assert.ok(!wantsFocusedCopy(m), m);
});

test('only points whose words are all in the file survive', () => {
  const { sections, dropped } = verifySections(
    [
      {
        heading: 'Frontend',
        items: ['React.js, HTML5, Tailwind CSS, CSS3, JavaScript (ES6+), Redux', 'Angular, Vue.js'],
      },
      { heading: 'Tools & Version Control', items: ['Git, GitHub, Postman, Vercel, Render, Electron'] },
      { heading: 'Cloud', items: ['AWS, Azure'] },
    ],
    RESUME,
  );
  assert.equal(dropped, 2);
  assert.deepEqual(
    sections.map((s) => [s.heading, s.items.length]),
    [
      ['Frontend', 1],
      ['Tools & Version Control', 1],
    ],
  );
});

test('model JSON is cleaned and shown point by point', () => {
  assert.equal(cleanSpec({ sections: [{ heading: 'x', items: [] }] }), null);
  const spec = cleanSpec({ title: 'Skills', sections: [{ heading: 'Backend', items: ['Node.js', ' Express.js '] }] });
  assert.equal(focusedMarkdown(spec), '**Skills**\n\n**Backend**\n- Node.js\n- Express.js');
});

test('"what is this!!! i want this as a word doc" exports the previous answer', () => {
  assert.deepEqual(routeAnswerExport('what is this man!!!! i want this as a word doc'), {
    action: 'export',
    output: 'docx',
    referential: true,
    convertVerb: false,
  });
  assert.equal(routeAnswerExport('yes'), null);
  assert.equal(routeAnswerExport('what is the capital of France? tell me more'), null);
});

test('a reply that claims a file without a file link is caught', () => {
  assert.ok(claimsFileWithoutLink('Word document created.'));
  assert.ok(claimsFileWithoutLink('I have created the PDF for you.'));
  assert.ok(!claimsFileWithoutLink('[Skills.docx (12 KB)](#chanakya-output=abc) Word document created.'));
  assert.ok(!claimsFileWithoutLink('React was created by Facebook in 2013.'));
});

test('the copy is scoped to the section the request names', () => {
  const text = `--- Page 1 ---
NAME
PROFESSIONAL SUMMARY
Developer with 4 years.
TECHNICAL SKILLS
React.js, Node.js
Git, GitHub
PROFESSIONAL EXPERIENCE
Built things.
PROJECTS
Chat app.`;
  const { sectionScope } = focused;
  assert.equal(sectionScope(text, 'create a pdf and add all the skillset from cv.pdf'), 'TECHNICAL SKILLS\nReact.js, Node.js\nGit, GitHub');
  assert.match(sectionScope(text, 'list the projects and experience'), /PROFESSIONAL EXPERIENCE[\s\S]*PROJECTS\nChat app\./);
  assert.equal(sectionScope(text, 'copy the hobbies'), text);
});
