// The AI tasks of PRD §7 (E6-5). Each takes a provider, its input and the
// task options, and returns its data with the prompt version to save.
export { extractPosting } from "./extract-posting";
export { extractProfile } from "./extract-profile";
export { guessLevels } from "./guess-levels";
// A resume import's spelling fixes and suggested sub-headings (jobauto fork).
export { fixSpelling } from "./fix-spelling";
export { groupPoints } from "./group-points";
export { translateProfile } from "./translate-profile";
export type { TaskOptions } from "./prompt-parts";
export { refineChat, type ChatTurn } from "./refine-chat";
export { regenerateUnit } from "./regenerate-unit";
export { tailorResume } from "./tailor-resume";
// Rewrite in… and the English copy (bewerbung fork).
export { translateDocument } from "./translate-document";
export { writeCoverLetter } from "./write-cover-letter";
export { writeEmail } from "./write-email";
export { classifyReply } from "./classify-reply";
export { draftReply } from "./draft-reply";
export { scorePosting } from "./score-posting";
export { answerQuestion } from "./answer-question";
export { prepareInterview } from "./prepare-interview";
export { writeMessage } from "./write-message";
// Call prep (jobauto fork). The apply assistant's plan-apply-form is imported from its own module.
export { prepareCall } from "./prepare-call";
// Work sample (jobauto fork).
export { writeWorkSample } from "./write-work-sample";
