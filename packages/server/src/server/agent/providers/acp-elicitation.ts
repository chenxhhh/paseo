import {
  RequestError,
  type ElicitationAction,
  type ElicitationContentValue,
} from "@agentclientprotocol/sdk";

import type { AgentPermissionRequest, AgentPermissionResponse } from "../agent-sdk-types.js";
import { splitMultiSelectAnswer } from "./question-card-answer.js";

/**
 * Wire payload returned for `elicitation/create`.
 * Note: In Rust `agent-client-protocol-schema`, `ElicitationResponse.action` uses
 * `#[serde(flatten)]` so the JSON-RPC result on the wire is flat (`{ action: "accept", content }`
 * / `{ action: "decline" }` / `{ action: "cancel" }`), matching SDK's `ElicitationAction`.
 */
export type ACPElicitationWireResponse = ElicitationAction & {
  _meta?: Record<string, unknown> | null;
};

export interface MappedElicitationOption {
  label: string;
  value: string;
  description?: string;
}

export type MappedElicitationFieldKind =
  | "single_select"
  | "multi_select"
  | "boolean"
  | "number"
  | "integer"
  | "text";

export interface MappedElicitationField {
  propKey: string;
  otherPropKey?: string;
  header: string;
  question: string;
  fieldKind: MappedElicitationFieldKind;
  options: MappedElicitationOption[];
  labelToValue: ReadonlyMap<string, string>;
  required: boolean;
  allowOther: boolean;
  allowEmpty: boolean;
}

export interface MappedFormElicitation {
  sessionId: string;
  elicitationId?: string;
  request: AgentPermissionRequest;
  fields: MappedElicitationField[];
}

const AGY_QUESTION_KEY_REGEX = /^q(\d+)(?:_other)?$/i;
const SHORT_HEADER_MAX_CHARS = 24;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRawOptionEntries(
  schema: Record<string, unknown>,
): Array<{ rawLabel: string; value: string; description?: string }> {
  let rawChoices: unknown[] | null = null;
  if (Array.isArray(schema.oneOf)) {
    rawChoices = schema.oneOf;
  } else if (Array.isArray(schema.anyOf)) {
    rawChoices = schema.anyOf;
  }

  const rawOptions: Array<{ rawLabel: string; value: string; description?: string }> = [];
  if (rawChoices) {
    for (const item of rawChoices) {
      if (!isObjectRecord(item) || typeof item.const !== "string") {
        continue;
      }
      const rawLabel = readNonEmptyString(item.title) ?? item.const;
      const description = readNonEmptyString(item.description);
      const entry: { rawLabel: string; value: string; description?: string } = {
        rawLabel,
        value: item.const,
      };
      if (description) {
        entry.description = description;
      }
      rawOptions.push(entry);
    }
    return rawOptions;
  }

  if (Array.isArray(schema.enum)) {
    const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : null;
    schema.enum.forEach((entry, index) => {
      if (typeof entry !== "string") {
        return;
      }
      const rawLabel = readNonEmptyString(enumNames?.[index]) ?? entry;
      rawOptions.push({ rawLabel, value: entry });
    });
  }
  return rawOptions;
}

function extractSelectOptionsFromSchema(
  schema: Record<string, unknown>,
): MappedElicitationOption[] {
  const rawOptions = readRawOptionEntries(schema);

  // Ensure every distinct option value maps to a unique label so UI round-trips stay lossless.
  const labelCounts = new Map<string, number>();
  for (const option of rawOptions) {
    labelCounts.set(option.rawLabel, (labelCounts.get(option.rawLabel) ?? 0) + 1);
  }
  const usedLabels = new Set<string>();
  return rawOptions.map((option) => {
    let label = option.rawLabel;
    if ((labelCounts.get(label) ?? 0) > 1 && option.value !== label) {
      label = `${label} (${option.value})`;
    }
    while (usedLabels.has(label)) {
      label = `${label} `;
    }
    usedLabels.add(label);
    const mapped: MappedElicitationOption = {
      label,
      value: option.value,
    };
    if (option.description) {
      mapped.description = option.description;
    }
    return mapped;
  });
}

function allocateUniqueHeader(
  propKey: string,
  propTitle: string | undefined,
  index: number,
  usedHeaders: Set<string>,
): string {
  const agyMatch = AGY_QUESTION_KEY_REGEX.exec(propKey);
  let baseHeader: string;
  if (agyMatch) {
    baseHeader = `Q${agyMatch[1]}`;
  } else if (propTitle && propTitle.length <= SHORT_HEADER_MAX_CHARS && !/[?？]$/.test(propTitle)) {
    baseHeader = propTitle;
  } else if (propKey.length <= SHORT_HEADER_MAX_CHARS) {
    baseHeader = propKey;
  } else {
    baseHeader = `Q${index + 1}`;
  }

  let candidate = baseHeader;
  let suffix = 2;
  while (usedHeaders.has(candidate)) {
    candidate = `${baseHeader} (${suffix})`;
    suffix += 1;
  }
  usedHeaders.add(candidate);
  return candidate;
}

interface MapPropertyContext {
  propKey: string;
  rawProp: Record<string, unknown>;
  companionOtherKey: string | undefined;
  hasCompanionOther: boolean;
  header: string;
  questionText: string;
  isRequired: boolean;
  hasExplicitRequired: boolean;
}

function mapPropertyToField(ctx: MapPropertyContext): MappedElicitationField {
  const {
    propKey,
    rawProp,
    companionOtherKey,
    hasCompanionOther,
    header,
    questionText,
    isRequired,
    hasExplicitRequired,
  } = ctx;
  const optionalUnlessRequired = hasExplicitRequired && !isRequired;

  if (rawProp.type === "array" && isObjectRecord(rawProp.items)) {
    const options = extractSelectOptionsFromSchema(rawProp.items);
    const field: MappedElicitationField = {
      propKey,
      header,
      question: questionText,
      fieldKind: "multi_select",
      options,
      labelToValue: new Map(options.map((opt) => [opt.label, opt.value])),
      required: isRequired,
      allowOther: hasCompanionOther || options.length === 0,
      allowEmpty: hasCompanionOther ? false : optionalUnlessRequired,
    };
    if (hasCompanionOther && companionOtherKey) {
      field.otherPropKey = companionOtherKey;
    }
    return field;
  }

  if (rawProp.type === "boolean") {
    const options: MappedElicitationOption[] = [
      { label: "Yes", value: "true" },
      { label: "No", value: "false" },
    ];
    return {
      propKey,
      header,
      question: questionText,
      fieldKind: "boolean",
      options,
      labelToValue: new Map(options.map((opt) => [opt.label, opt.value])),
      required: isRequired,
      allowOther: false,
      allowEmpty: optionalUnlessRequired,
    };
  }

  if (rawProp.type === "number" || rawProp.type === "integer") {
    return {
      propKey,
      header,
      question: questionText,
      fieldKind: rawProp.type,
      options: [],
      labelToValue: new Map(),
      required: isRequired,
      allowOther: true,
      allowEmpty: optionalUnlessRequired,
    };
  }

  const selectOptions = extractSelectOptionsFromSchema(rawProp);
  if (selectOptions.length > 0) {
    const field: MappedElicitationField = {
      propKey,
      header,
      question: questionText,
      fieldKind: "single_select",
      options: selectOptions,
      labelToValue: new Map(selectOptions.map((opt) => [opt.label, opt.value])),
      required: isRequired,
      allowOther: hasCompanionOther,
      allowEmpty: hasCompanionOther ? false : optionalUnlessRequired,
    };
    if (hasCompanionOther && companionOtherKey) {
      field.otherPropKey = companionOtherKey;
    }
    return field;
  }

  return {
    propKey,
    header,
    question: questionText,
    fieldKind: "text",
    options: [],
    labelToValue: new Map(),
    required: isRequired,
    allowOther: true,
    allowEmpty: AGY_QUESTION_KEY_REGEX.test(propKey) ? false : optionalUnlessRequired,
  };
}

function extractMappedFieldsFromSchema(
  requestedSchema: Record<string, unknown>,
  message: string,
): MappedElicitationField[] {
  const rawProperties = isObjectRecord(requestedSchema.properties)
    ? requestedSchema.properties
    : {};
  const requiredList = Array.isArray(requestedSchema.required)
    ? requestedSchema.required.filter((entry): entry is string => typeof entry === "string")
    : [];
  const requiredSet = new Set(requiredList);
  const hasExplicitRequired = requiredSet.size > 0;

  const consumedKeys = new Set<string>();
  const fields: MappedElicitationField[] = [];
  const usedHeaders = new Set<string>();

  for (const [propKey, rawProp] of Object.entries(rawProperties)) {
    if (consumedKeys.has(propKey) || !isObjectRecord(rawProp)) {
      continue;
    }

    const companionOtherKey = !propKey.endsWith("_other") ? `${propKey}_other` : undefined;
    const rawCompanionOther =
      companionOtherKey && isObjectRecord(rawProperties[companionOtherKey])
        ? rawProperties[companionOtherKey]
        : undefined;
    const hasCompanionOther = rawCompanionOther?.type === "string";
    if (hasCompanionOther && companionOtherKey) {
      consumedKeys.add(companionOtherKey);
    }

    const propTitle = readNonEmptyString(rawProp.title);
    const propDescription = readNonEmptyString(rawProp.description);
    const questionText = propTitle ?? propDescription ?? message;
    const header = allocateUniqueHeader(propKey, propTitle, fields.length, usedHeaders);

    fields.push(
      mapPropertyToField({
        propKey,
        rawProp,
        companionOtherKey,
        hasCompanionOther,
        header,
        questionText,
        isRequired: requiredSet.has(propKey),
        hasExplicitRequired,
      }),
    );
  }

  if (fields.length === 0) {
    const confirmOption: MappedElicitationOption = { label: "Confirm", value: "confirm" };
    fields.push({
      propKey: "__confirm__",
      header: "Confirm",
      question: message,
      fieldKind: "single_select",
      options: [confirmOption],
      labelToValue: new Map([[confirmOption.label, confirmOption.value]]),
      required: false,
      allowOther: false,
      allowEmpty: false,
    });
  }

  return fields;
}

function buildQuestionInputPayload(fields: readonly MappedElicitationField[]): {
  questions: Array<{
    question: string;
    header: string;
    options: Array<{ label: string; description?: string }>;
    multiSelect: boolean;
    allowOther: boolean;
    allowEmpty?: boolean;
  }>;
} {
  const questions = fields.map((field) => {
    const options = field.options.map((opt) => {
      const item: { label: string; description?: string } = { label: opt.label };
      if (opt.description) {
        item.description = opt.description;
      }
      return item;
    });
    const questionItem: {
      question: string;
      header: string;
      options: Array<{ label: string; description?: string }>;
      multiSelect: boolean;
      allowOther: boolean;
      allowEmpty?: boolean;
    } = {
      question: field.question,
      header: field.header,
      options,
      multiSelect: field.fieldKind === "multi_select",
      allowOther: field.allowOther,
    };
    if (field.allowEmpty) {
      questionItem.allowEmpty = true;
    }
    return questionItem;
  });
  return { questions };
}

/**
 * Validates and converts an ACP `elicitation/create` JSON-RPC payload into a Paseo
 * `AgentPermissionRequest` (`kind: "question"`) rendered by `<QuestionFormCard>`.
 */
export function parseACPFormElicitationRequest(input: {
  provider: string;
  requestId: string;
  params: Record<string, unknown>;
}):
  | { kind: "mapped"; elicitation: MappedFormElicitation }
  | { kind: "decline"; response: ACPElicitationWireResponse } {
  const { provider, requestId, params } = input;
  const sessionId = readNonEmptyString(params.sessionId);
  if (!sessionId) {
    throw RequestError.invalidParams({ reason: "elicitation/create requires sessionId" });
  }

  const mode = params.mode;
  if (mode !== undefined && mode !== "form") {
    return { kind: "decline", response: { action: "decline" } };
  }

  const requestedSchema = params.requestedSchema;
  if (!isObjectRecord(requestedSchema)) {
    throw RequestError.invalidParams({
      reason: "elicitation/create form mode requires requestedSchema",
    });
  }

  const message = readNonEmptyString(params.message) ?? "The agent requested additional input.";
  const elicitationId = readNonEmptyString(params.elicitationId);
  const fields = extractMappedFieldsFromSchema(requestedSchema, message);
  const inputPayload = buildQuestionInputPayload(fields);

  const metadata: Record<string, unknown> = { rawRequest: params };
  if (elicitationId) {
    metadata.elicitationId = elicitationId;
  }

  const request: AgentPermissionRequest = {
    id: requestId,
    provider,
    name: "ask_question",
    kind: "question",
    title: message,
    input: inputPayload,
    detail: {
      type: "unknown",
      input: inputPayload,
      output: null,
    },
    metadata,
  };

  const elicitation: MappedFormElicitation = {
    sessionId,
    request,
    fields,
  };
  if (elicitationId) {
    elicitation.elicitationId = elicitationId;
  }

  return {
    kind: "mapped",
    elicitation,
  };
}

function applyFieldAnswerToContent(
  field: MappedElicitationField,
  trimmed: string,
  content: Record<string, ElicitationContentValue>,
): void {
  if (!trimmed) {
    if (field.fieldKind === "multi_select" && field.required) {
      content[field.propKey] = [];
    }
    return;
  }

  switch (field.fieldKind) {
    case "single_select": {
      const matchedValue = field.labelToValue.get(trimmed);
      if (matchedValue !== undefined) {
        content[field.propKey] = matchedValue;
      } else if (field.otherPropKey) {
        content[field.otherPropKey] = trimmed;
      } else {
        content[field.propKey] = trimmed;
      }
      return;
    }
    case "multi_select": {
      const { selected, custom } = splitMultiSelectAnswer(
        trimmed,
        field.options.map((opt) => opt.label),
      );
      const mappedSelected = selected.map((label) => field.labelToValue.get(label) ?? label);
      if (mappedSelected.length > 0 || field.required) {
        content[field.propKey] = mappedSelected;
      }
      if (!custom) {
        return;
      }
      if (field.otherPropKey) {
        content[field.otherPropKey] = custom;
      } else {
        content[field.propKey] = [...mappedSelected, custom];
      }
      return;
    }
    case "boolean": {
      const normalized = trimmed.toLowerCase();
      content[field.propKey] = normalized === "yes" || normalized === "true";
      return;
    }
    case "number":
    case "integer": {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        content[field.propKey] = field.fieldKind === "integer" ? Math.trunc(parsed) : parsed;
      }
      return;
    }
    case "text": {
      content[field.propKey] = trimmed;
    }
  }
}

/**
 * Converts Paseo's `AgentPermissionResponse` from `<QuestionFormCard>` back into an
 * ACP `elicitation/create` response matching the original `requestedSchema`.
 */
export function buildACPFormElicitationResponse(
  fields: readonly MappedElicitationField[],
  response: AgentPermissionResponse,
): ACPElicitationWireResponse {
  if (response.behavior !== "allow") {
    return { action: "decline" };
  }

  const rawAnswers =
    isObjectRecord(response.updatedInput) && isObjectRecord(response.updatedInput.answers)
      ? response.updatedInput.answers
      : {};

  const content: Record<string, ElicitationContentValue> = {};
  for (const field of fields) {
    if (field.propKey === "__confirm__") {
      continue;
    }
    const rawValue = rawAnswers[field.header];
    const trimmed = typeof rawValue === "string" ? rawValue.trim() : "";
    applyFieldAnswerToContent(field, trimmed, content);
  }

  return {
    action: "accept",
    content,
  };
}

export interface ParsedAutonomousAskQuestion {
  request: AgentPermissionRequest;
  fields: MappedElicitationField[];
}

export interface ResolvedAutonomousQuestionAnswers {
  answersByHeader: Record<string, string | string[]>;
  formattedText: string;
  followUpPrompt: string;
}

function parseRawAutonomousQuestionList(rawQuestions: unknown): unknown[] {
  if (Array.isArray(rawQuestions)) {
    return rawQuestions;
  }
  if (typeof rawQuestions === "string") {
    const trimmed = rawQuestions.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
  }
  return [];
}

function parseAutonomousQuestionOptions(rawOptions: unknown): MappedElicitationOption[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const rawEntries: Array<{ rawLabel: string; value: string; description?: string }> = [];
  for (const entry of rawOptions) {
    if (typeof entry === "string") {
      const label = readNonEmptyString(entry);
      if (label) {
        rawEntries.push({ rawLabel: label, value: label });
      }
      continue;
    }
    if (!isObjectRecord(entry)) {
      continue;
    }
    const label = readNonEmptyString(entry.label) ?? readNonEmptyString(entry.title);
    if (!label) {
      continue;
    }
    const value = readNonEmptyString(entry.value) ?? label;
    const description = readNonEmptyString(entry.description);
    const mapped: { rawLabel: string; value: string; description?: string } = {
      rawLabel: label,
      value,
    };
    if (description) {
      mapped.description = description;
    }
    rawEntries.push(mapped);
  }

  const usedLabels = new Set<string>();
  return rawEntries.map((entry) => {
    let label = entry.rawLabel;
    while (usedLabels.has(label)) {
      label = `${label} `;
    }
    usedLabels.add(label);
    const option: MappedElicitationOption = {
      label,
      value: entry.value,
    };
    if (entry.description) {
      option.description = entry.description;
    }
    return option;
  });
}

/**
 * Parses an Antigravity autonomous `ask_question` transcript tool call into a Paseo
 * `AgentPermissionRequest` (`kind: "question"`) rendered by `<QuestionFormCard>`.
 */
export function parseAutonomousAskQuestionToolCall(input: {
  provider: string;
  requestId: string;
  args: Record<string, unknown>;
  titleFallback?: string;
}): ParsedAutonomousAskQuestion | null {
  const rawList = parseRawAutonomousQuestionList(input.args.questions);
  if (rawList.length === 0) {
    return null;
  }

  const fields: MappedElicitationField[] = [];
  for (const item of rawList) {
    if (!isObjectRecord(item)) {
      continue;
    }
    const questionText = readNonEmptyString(item.question) ?? readNonEmptyString(item.title);
    if (!questionText) {
      continue;
    }
    const index = fields.length + 1;
    const propKey = `q${index}`;
    const header = `Q${index}`;
    const multiSelect = item.is_multi_select === true || item.multiSelect === true;
    const options = parseAutonomousQuestionOptions(item.options);
    let fieldKind: MappedElicitationFieldKind = "text";
    if (multiSelect) {
      fieldKind = "multi_select";
    } else if (options.length > 0) {
      fieldKind = "single_select";
    }

    fields.push({
      propKey,
      otherPropKey: `${propKey}_other`,
      header,
      question: questionText,
      fieldKind,
      options,
      labelToValue: new Map(options.map((opt) => [opt.label, opt.value])),
      required: true,
      allowOther: true,
      allowEmpty: false,
    });
  }

  if (fields.length === 0) {
    return null;
  }

  const inputPayload = buildQuestionInputPayload(fields);
  const title =
    fields.length === 1
      ? fields[0]!.question
      : (readNonEmptyString(input.titleFallback) ?? "The agent requested additional input.");

  const request: AgentPermissionRequest = {
    id: input.requestId,
    provider: input.provider,
    name: "ask_question",
    kind: "question",
    title,
    input: inputPayload,
    detail: {
      type: "unknown",
      input: inputPayload,
      output: null,
    },
    metadata: {
      rawToolArgs: input.args,
      autonomous: true,
    },
  };

  return { request, fields };
}

function readAnswerForAutonomousField(
  rawAnswers: Record<string, unknown>,
  field: MappedElicitationField,
  index: number,
): string {
  const candidateKeys = [field.header, `Question ${index + 1}`, field.question, field.propKey];
  for (const key of candidateKeys) {
    const value = rawAnswers[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return "";
}

/**
 * Validates `<QuestionFormCard>` answers for an autonomous Antigravity `ask_question`
 * tool call and formats the follow-up user prompt that resumes the session.
 */
export function buildAutonomousQuestionFollowUp(
  fields: readonly MappedElicitationField[],
  response: Extract<AgentPermissionResponse, { behavior: "allow" }>,
): ResolvedAutonomousQuestionAnswers {
  const rawAnswers =
    isObjectRecord(response.updatedInput) && isObjectRecord(response.updatedInput.answers)
      ? response.updatedInput.answers
      : {};

  const answersByHeader: Record<string, string | string[]> = {};
  const summaryBlocks: string[] = [];
  const promptBlocks: string[] = [];

  fields.forEach((field, index) => {
    const trimmed = readAnswerForAutonomousField(rawAnswers, field, index);
    if (!trimmed && field.required) {
      throw new Error(`Answer ${field.header} before submitting`);
    }

    if (field.fieldKind === "multi_select") {
      const { selected, custom } = splitMultiSelectAnswer(
        trimmed,
        field.options.map((opt) => opt.label),
      );
      const values = custom ? [...selected, custom] : selected;
      answersByHeader[field.header] = values;
      const displayValue = values.join(", ");
      summaryBlocks.push(`${field.question}\n${displayValue}`);
      promptBlocks.push(`${index + 1}. ${field.question}\n${displayValue}`);
      return;
    }

    answersByHeader[field.header] = trimmed;
    summaryBlocks.push(`${field.question}\n${trimmed}`);
    promptBlocks.push(`${index + 1}. ${field.question}\n${trimmed}`);
  });

  return {
    answersByHeader,
    formattedText: summaryBlocks.join("\n\n"),
    followUpPrompt: `Answers to your questions:\n\n${promptBlocks.join("\n\n")}`,
  };
}
