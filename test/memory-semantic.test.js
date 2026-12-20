// A small, reproducible retrieval check for changes to the model, tokenizer
// or cutoffs. Each correct answer competes with the other nineteen notes.
// The exact wording is synthetic. These counts describe this fixture only.
import test from "node:test";
import assert from "node:assert/strict";
import { rankMemories } from "../src/memory.js";
import { memoryFeatures, rankRecall, recallQuery } from "../src/memory-recall.js";
import { recalledMemoriesNote } from "../src/learning/memory-note.js";

// [question, note summary, saved text]
const questions = [
  ["Who takes care of my teeth?", "Dentist", "Dr. Santos does my dental cleanings."],
  ["Where did I leave my bicycle?", "Bike storage", "My cycle is in the garage by the stairs."],
  ["Where do I send packages?", "Shipping address", "Deliver parcels to my PO box at the post office."],
  ["Which train do I catch?", "Rail commute", "Use the commuter railway from Riverside station."],
  ["When is my rent due?", "Monthly lease", "Pay the landlord on the first of each month."],
  ["Where do I get a haircut?", "Barber", "Leo's salon is near town hall."],
  ["How do I connect to wireless internet?", "Network setup", "Join the guest WiFi at reception."],
  ["What is my favorite color?", "Design preference", "I like navy blue best."],
  ["What clothes do I wear to work?", "Office dress code", "Staff attire is business casual."],
  ["Where can I get gasoline?", "Fuel stop", "I fill the tank at the petrol station by the lake."],
  ["When are we eating dinner?", "Evening meal", "Supper is at six on weekdays."],
  ["How should I bill a customer?", "Invoicing", "Email clients a PDF with the payment terms."],
  ["How can I reach the help desk?", "Technical support", "Contact IT by email or phone."],
  ["Who looks after the dog?", "Pet sitter", "Morgan walks the puppy on weekdays."],
  ["Where do I exercise?", "Gym membership", "I go to the fitness center near campus."],
  ["Where are my holiday pictures?", "Vacation photos", "The travel album is on the external drive."],
  ["Where do I put meeting notes?", "Minutes archive", "Save conference summaries to the team folder."],
  ["Which language do I speak?", "Communication", "I am fluent in Spanish and English."],
  ["Where do we buy vegetables?", "Groceries", "We shop at the farmers market every Saturday."],
  ["I need a new password", "Login recovery", "Request an access reset through the account portal."],
];

const unrelated = [
  "renew the passport", "concert tickets", "holiday bread recipes", "how can I increase savings?",
  "which movie do I like?", "how to read a book", "submit the expense report", "repair water damage",
  "schedule a vaccination", "can I add a calendar event",
];

const notes = questions.map(([, description, content], i) => ({
  name: "item-" + i, description, content, type: "fact", status: "active", provenance: "user-explicit",
}));

test("paraphrases improve search over words and links without adding unrelated notes to chat", () => {
  const index = notes.map(memory => {
    const { head, body, entities } = memoryFeatures(memory);
    return { item: { memory, entities }, head, body };
  });
  const missed = [], volunteered = [];
  for (const [i, [question]] of questions.entries()) {
    const target = notes[i];
    const baseline = rankRecall(recallQuery(question), index);
    assert.ok(!baseline.some(hit => hit.memory === target), "a word or link now answers " + question);
    const top = rankMemories(question, notes).slice(0, 3);
    if (!top.some(hit => hit.memory === target)) missed.push(question);
    const note = recalledMemoriesNote(question, notes);
    if (note) {
      assert.ok(note.includes(target.content), question);
      assert.ok(!notes.some(other => other !== target && note.includes(other.content)), question);
      volunteered.push(question);
    }
  }
  assert.ok(missed.length <= 3, "missing from the first three results: " + missed.join(", "));
  assert.ok(volunteered.length >= 10, "only " + volunteered.length + " questions recalled automatically");
  for (const question of unrelated) assert.equal(recalledMemoriesNote(question, notes), "", question);
});
