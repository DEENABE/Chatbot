import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectUserMood,
  buildEmojiToneGuidance,
  missingMoodEmojiSuffix,
} from './emojiTone.js';

test('detectUserMood classifies greetings, emotions, humor, formal requests, and neutral queries', () => {
  assert.equal(detectUserMood('Hi there!'), 'greeting');
  assert.equal(detectUserMood('Good morning how are you?'), 'greeting');
  assert.equal(detectUserMood('Thank you so much, that helped!'), 'gratitude');
  assert.equal(detectUserMood('Awesome! I got the job today!'), 'celebration');
  assert.equal(detectUserMood('Voice recognition is working well'), 'celebration');
  assert.equal(detectUserMood('I am feeling really stressed and overwhelmed today'), 'sad');
  assert.equal(detectUserMood('Ugh this error keeps crashing and nothing works'), 'frustrated');
  assert.equal(detectUserMood('Haha tell me a funny joke'), 'humor');
  assert.equal(detectUserMood('Write a strictly formal legal notice with no emojis'), 'formal');
  assert.equal(detectUserMood('Explain how transformers work in deep learning'), 'neutral');
});

test('buildEmojiToneGuidance tailors ChatGPT-4 emoji instructions per mood', () => {
  const sad = buildEmojiToneGuidance('I had a rough day and feel down');
  assert.equal(sad.mood, 'sad');
  assert.ok(sad.guidance.includes('empathy') && sad.guidance.includes('💙'));

  const formal = buildEmojiToneGuidance('Draft a formal letter, no emojis please');
  assert.equal(formal.mood, 'formal');
  assert.ok(formal.guidance.includes('NO emojis'));

  const neutral = buildEmojiToneGuidance('Summarize quarterly KPIs');
  assert.equal(neutral.mood, 'neutral');
  assert.ok(neutral.guidance.includes('😊') && neutral.guidance.includes('code blocks'));
});

test('missingMoodEmojiSuffix adds a fitting smile/mood emoji only when model omitted one on emotional turns', () => {
  assert.equal(missingMoodEmojiSuffix('greeting', 'Hello! How can I help you today?'), ' 😊');
  assert.equal(missingMoodEmojiSuffix('celebration', 'Congratulations on the great news!'), ' 🎉');
  assert.equal(missingMoodEmojiSuffix('sad', 'I am sorry you are going through a tough time.'), ' 💙');
  // Already has an emoji -> no duplicate appended
  assert.equal(missingMoodEmojiSuffix('greeting', 'Hello! Great to see you 😊'), '');
  // Neutral/formal/code block -> never appended
  assert.equal(missingMoodEmojiSuffix('neutral', 'Here is the summary.'), '');
  assert.equal(missingMoodEmojiSuffix('formal', 'Dear Sir,'), '');
  assert.equal(missingMoodEmojiSuffix('greeting', '```js\nconsole.log("hi");\n```'), '');
});
