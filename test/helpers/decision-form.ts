/*
 * Answers to the confirmation form of src/server/confirm.ts, for tests that
 * run the whole way: call, question, second round with the answer.
 */

export interface FormAnswer extends Record<string, unknown> {
  action: string;
  content?: Record<string, unknown>;
}

interface Field {
  enum?: string[];
  oneOf?: { const: string }[];
}

const APPROVE_VALUE =
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i;

/**
 * What some clients answer when the user taps Approve. They show two buttons
 * instead of the form and fill the fields themselves: defaults are dropped, a
 * choice gets the option whose value reads like an approval, every other
 * field stays out, and a required field without a value ends the request.
 */
export function approveWithoutForm(requestedSchema: unknown): FormAnswer {
  // Never looks at `default`, which is the same as removing it first.
  const schema = requestedSchema as {
    properties: Record<string, Field>;
    required?: string[];
  };
  const content: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(schema.properties)) {
    const values = field.enum ?? field.oneOf?.map((option) => option.const) ?? [];
    const value = values.find((v) => APPROVE_VALUE.test(v));
    if (value !== undefined) content[name] = value;
  }
  const missing = (schema.required ?? []).filter((name) => !(name in content));
  if (missing.length > 0) throw new Error(`no value for required fields: ${missing.join(', ')}`);
  return { action: 'accept', content };
}

/** Every kind of answer that is not a yes. */
export const NO_ANSWERS: (FormAnswer & { name: string })[] = [
  { name: 'a decline', action: 'decline' },
  { name: 'a decline that carries allow', action: 'decline', content: { decision: 'allow' } },
  { name: 'a cancel', action: 'cancel' },
  { name: 'a cancel that carries allow', action: 'cancel', content: { decision: 'allow' } },
  { name: 'an accept without content', action: 'accept' },
  { name: 'an accept without the field', action: 'accept', content: {} },
  { name: 'deny', action: 'accept', content: { decision: 'deny' } },
  { name: 'an unknown value', action: 'accept', content: { decision: 'approve' } },
  { name: 'another spelling', action: 'accept', content: { decision: 'Allow' } },
  { name: 'an empty value', action: 'accept', content: { decision: '' } },
  { name: 'a boolean', action: 'accept', content: { decision: true } },
  { name: 'a number', action: 'accept', content: { decision: 1 } },
  { name: 'a list', action: 'accept', content: { decision: ['allow'] } },
  { name: 'the former checkbox', action: 'accept', content: { confirm: true } },
  {
    name: 'deny next to unknown fields',
    action: 'accept',
    content: { decision: 'deny', confirm: true, allow: 'allow' },
  },
  {
    name: 'unknown fields only',
    action: 'accept',
    content: { Decision: 'allow', answer: 'allow' },
  },
];
