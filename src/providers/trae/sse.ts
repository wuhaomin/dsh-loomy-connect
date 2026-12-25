/** Translate Trae's native SSE event stream into OpenAI chat-completion chunks. */
import { randomUUID } from 'node:crypto'

function eventKind(event: string, data: string): string {
  if (event !== '') return event.trim().toLowerCase()
  try {
    const parsed: unknown = JSON.parse(data)
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>
      for (const key of ['event', 'type', 'event_type']) {
        if (typeof record[key] === 'string' && record[key] !== '') return (record[key] as string).toLowerCase()
      }
      if ('response' in record || 'reasoning_content' in record) return 'output'
      if ('finish_reason' in record) return 'done'
    }
  } catch { /* non-JSON data line: ignore */ }
  return ''
}

function safeJson(data: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(data)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch { return undefined }
}

function chunk(model: string, id: string, delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`
}

function finishChunk(model: string, id: string, reason: string): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  })}\n\n`
}

/**
 * Split arbitrary SSE bytes into events and emit OpenAI frames.
 *
 * Handles both CN frames (`event:output` + `data:…` + blank line) and SG frames
 * that carry no `event:` line, by dispatching as soon as a data line identifies
 * itself. Queue notices are dropped rather than injected into the assistant
 * text, so they cannot pollute the conversation history.
 */
export function createTraeSseTransformer(model: string): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let event = ''
  let dataLines: string[] = []
  let id = `chatcmpl-${randomUUID()}`
  let sawDone = false

  const emit = (controller: TransformStreamDefaultController<Uint8Array>, text: string): void => {
    if (text !== '') controller.enqueue(encoder.encode(text))
  }

  const dispatch = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    const data = dataLines.join('\n')
    const kind = eventKind(event, data)
    event = ''
    dataLines = []
    if (data === '' || kind === '' || kind === 'metadata' || kind === 'request_wait_in_queue') return
    const parsed = safeJson(data)
    if (kind === 'output') {
      const content = typeof parsed?.['response'] === 'string' ? parsed['response'] : ''
      const reasoning = typeof parsed?.['reasoning_content'] === 'string' ? parsed['reasoning_content'] : ''
      if (content === '' && reasoning === '') return
      const delta: Record<string, unknown> = { role: 'assistant' }
      if (content !== '') delta['content'] = content
      if (reasoning !== '') delta['reasoning_content'] = reasoning
      emit(controller, chunk(model, id, delta))
    } else if (kind === 'token_usage') {
      const usage: Record<string, unknown> = {}
      for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
        if (typeof parsed?.[key] === 'number') usage[key] = parsed[key]
      }
      if (Object.keys(usage).length > 0) {
        emit(controller, `data: ${JSON.stringify({
          id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
          choices: [], usage,
        })}\n\n`)
      }
    } else if (kind === 'done') {
      sawDone = true
      emit(controller, finishChunk(model, id, typeof parsed?.['finish_reason'] === 'string' ? parsed['finish_reason'] : 'stop'))
      emit(controller, 'data: [DONE]\n\n')
    } else if (kind === 'error') {
      sawDone = true
      emit(controller, finishChunk(model, id, 'stop'))
      emit(controller, 'data: [DONE]\n\n')
    }
  }

  const handleLine = (controller: TransformStreamDefaultController<Uint8Array>, line: string): void => {
    const trimmed = line.trim()
    if (trimmed === '') {
      dispatch(controller)
    } else if (trimmed.toLowerCase().startsWith('event:')) {
      event = trimmed.slice(6).trim()
    } else if (trimmed.startsWith('data:')) {
      const data = trimmed.slice(5).trim()
      dataLines.push(data)
      // Dispatch immediately when the data identifies its own event type; works
      // with and without trailing blank lines.
      if (eventKind(event, data) !== '') dispatch(controller)
    }
  }

  return new TransformStream({
    transform(view, controller) {
      buffer += decoder.decode(view, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        handleLine(controller, buffer.slice(0, newline).replace(/\r$/u, ''))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    },
    flush(controller) {
      buffer += decoder.decode()
      for (const line of buffer.split('\n')) handleLine(controller, line)
      dispatch(controller)
      if (!sawDone) {
        emit(controller, finishChunk(model, id, 'stop'))
        emit(controller, 'data: [DONE]\n\n')
      }
    },
  })
}
