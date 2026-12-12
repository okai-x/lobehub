/**
 * True when `messages` contains an entry with no DB id — a non-persisted
 * (ephemeral / suppressed) message that cannot be reconstructed from a query.
 *
 * The group-member supervisor instruction is the canonical case: it's injected
 * via `suppressUserMessage` + `ephemeralUserMessage`, drives the member's turn,
 * but is deliberately never written as a `role: 'user'` row (so it has a falsy
 * `id`). Ops carrying such a message keep their full working set in Redis
 * instead of being stripped + rehydrated from the DB, which would silently drop
 * the prompt. The server's state persistence (`AgentStateManager`), its step
 * entry read (`queryStepEntryMessages`) and the tool batch executor's skipped
 * re-read must agree on this test, so all three share this one definition.
 */
export const hasNonPersistedMessage = (messages: unknown): boolean =>
  Array.isArray(messages) &&
  messages.some((m) => m && typeof m === 'object' && (m as any).role && !(m as any).id);

/**
 * Overlay an operation's per-turn `ephemeralUserMessage` onto the persisted
 * source user message (`state.origin.sourceMessageId`) when hydrating messages
 * from Postgres, so every LLM step sees the ephemeral turn input while the DB
 * and UI keep the clean persisted prompt.
 */
export const applyEphemeralUserMessage = <
  T extends { content?: unknown; id?: string; role?: string },
>(
  messages: T[],
  state: { ephemeralUserMessage?: string; origin?: { sourceMessageId?: string } },
): T[] => {
  const override = state.ephemeralUserMessage;
  const sourceMessageId = state.origin?.sourceMessageId;
  if (!override || !sourceMessageId) return messages;

  let changed = false;
  const next = messages.map((msg) => {
    if (msg.id === sourceMessageId && msg.role === 'user' && msg.content !== override) {
      changed = true;
      return { ...msg, content: override };
    }
    return msg;
  });

  return changed ? next : messages;
};

/**
 * Scrub model-only `ephemeralUserMessage` state and any in-flight copies under
 * `messages`, `initialContext.payload.message`, or `request` before serializing
 * an `AgentState` onto client/SSE/Gateway events.
 *
 * Returns a projected copy without mutating `state`, so subsequent model steps
 * in the same operation keep receiving `ephemeralUserMessage`.
 */
export const stripEphemeralAgentState = <T extends Record<string, any>>(
  state: T | undefined,
): T | undefined => {
  if (!state || typeof state !== 'object') return state;

  const ephemeral =
    typeof state.ephemeralUserMessage === 'string' ? state.ephemeralUserMessage : undefined;
  const cleanContent =
    typeof state.ephemeralUserPromptCleanContent === 'string'
      ? state.ephemeralUserPromptCleanContent
      : '';
  const hasTopLevelEphemeral =
    'ephemeralUserMessage' in state || 'ephemeralUserPromptCleanContent' in state;
  const hasPendingRequestEphemeral =
    Boolean(state.request) &&
    typeof state.request === 'object' &&
    'ephemeralUserMessage' in state.request;

  if (!hasTopLevelEphemeral && !hasPendingRequestEphemeral) {
    return state;
  }

  const {
    ephemeralUserMessage: _ephemeral,
    ephemeralUserPromptCleanContent: _clean,
    ...rest
  } = state;

  const projected: Record<string, any> = { ...rest };

  if (hasPendingRequestEphemeral) {
    const { ephemeralUserMessage: _reqEphemeral, ...requestRest } = state.request as Record<
      string,
      unknown
    >;
    projected.request = requestRest;
  }

  if (ephemeral && Array.isArray(projected.messages)) {
    const sourceMessageId =
      typeof state.origin?.sourceMessageId === 'string' ? state.origin.sourceMessageId : undefined;
    let messagesChanged = false;
    const scrubbedMessages = projected.messages.map((msg: any) => {
      if (
        msg &&
        typeof msg === 'object' &&
        msg.role === 'user' &&
        msg.content === ephemeral &&
        (!sourceMessageId || msg.id === sourceMessageId || !msg.id)
      ) {
        messagesChanged = true;
        return { ...msg, content: cleanContent };
      }
      return msg;
    });
    if (messagesChanged) projected.messages = scrubbedMessages;
  }

  const initialPayloadMessages = projected.initialContext?.payload?.message;
  if (ephemeral && Array.isArray(initialPayloadMessages)) {
    let payloadChanged = false;
    const scrubbedPayloadMessages = initialPayloadMessages.map((entry: any) => {
      if (entry && typeof entry === 'object' && entry.content === ephemeral) {
        payloadChanged = true;
        return { ...entry, content: cleanContent };
      }
      return entry;
    });
    if (payloadChanged) {
      projected.initialContext = {
        ...projected.initialContext,
        payload: {
          ...projected.initialContext.payload,
          message: scrubbedPayloadMessages,
        },
      };
    }
  }

  return projected as T;
};
