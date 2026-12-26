import { ConvexError } from "convex/values";
import { MAX_COMMENT_AGENT, MAX_COMMENT_EMOJI, MAX_COMMENT_REPLY_KEY, MAX_COMMENT_TEXT } from "../worker-access/limits";

/** The longest element key: a graph key a diagram names an element by. */
export const MAX_ELEMENT_KEY = 200;

const refuse = (message: string): never => {
  throw new ConvexError({ tag: "CommentRefused", message });
};

export const refuseWorkflowName = (workflow: string): void => {
  if (workflow.length === 0 || workflow.length > 200) refuse("a workflow's name is 1 to 200 characters");
};

/** Characters as a person counts them: Unicode code points, so an emoji is one, never two UTF-16 halves. */
const characters = (text: string): number => [...text].length;

const ELEMENT_KEY = /^(?:(?:step|decision|event|line):[^\s]+|end:.+)$/;

/** Refuses anything but one element of a workflow's graph: `step:<id>`, `decision:<id>`, `event:<id>`, `line:<id>` or `end:<state>`. */
export const refuseElementKey = (element: string): void => {
  if (characters(element) > MAX_ELEMENT_KEY || !ELEMENT_KEY.test(element))
    refuse(`${JSON.stringify(element.slice(0, MAX_ELEMENT_KEY))} isn't an element of a workflow's diagram`);
};

/** Refuses a comment's text that is empty (blank counts) or longer than `MAX_COMMENT_TEXT` characters. */
export const refuseCommentText = (text: string): void => {
  if (text.trim().length === 0) refuse("a comment has text");
  if (characters(text) > MAX_COMMENT_TEXT) refuse(`a comment is at most ${MAX_COMMENT_TEXT} characters`);
};

export const refuseEmoji = (emoji: string): void => {
  if (emoji.trim().length === 0 || characters(emoji) > MAX_COMMENT_EMOJI) refuse(`a reaction is one emoji of at most ${MAX_COMMENT_EMOJI} characters`);
};

const AGENT_NAME = /^[a-z][a-z0-9-]*$/;

export const refuseAgentName = (agent: string): void => {
  if (agent.length > MAX_COMMENT_AGENT || !AGENT_NAME.test(agent))
    refuse(`an agent's name is lowercase letters, digits and hyphens, starting with a letter, at most ${MAX_COMMENT_AGENT} characters`);
};

export const refuseReplyKey = (key: string): void => {
  if (key.length === 0 || characters(key) > MAX_COMMENT_REPLY_KEY) refuse(`a reply's key is 1 to ${MAX_COMMENT_REPLY_KEY} characters`);
};

/** A proposal's ref is a row id of `workflowProposals`: never empty, and as short as any key. */
export const refuseVersion = (version: { readonly kind: "current" } | { readonly kind: "proposal"; readonly ref: string }): void => {
  if (version.kind === "proposal" && (version.ref.length === 0 || version.ref.length > MAX_ELEMENT_KEY)) refuse("a proposal's ref is 1 to 200 characters");
};

/** Whether a reaction is a thumbs up: 👍 alone or with a skin tone, which a person means the same way. */
export const isThumbsUp = (emoji: string): boolean => /^\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?$/u.test(emoji);
