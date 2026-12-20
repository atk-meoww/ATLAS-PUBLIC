import pino, { type DestinationStream, type Logger } from 'pino';
import { REDACTED, redactValue } from './redact';

export { REDACTED, isSensitiveKey, redactString, redactValue } from './redact';

export type AtlasLogger = Logger;

export interface CreateLoggerOptions {
  service: string;
  level?: string;
  destination?: DestinationStream;
}

const PINO_REDACT_PATHS = [
  'password',
  'token',
  'secret',
  'authorization',
  'cookie',
  'privateKey',
  'sourceContent',
  'codeContent',
  '*.password',
  '*.token',
  '*.secret',
  '*.authorization',
  '*.privateKey',
  '*.sourceContent',
  '*.codeContent',
];

/**
 * Creates a structured JSON logger with automatic secret and source-code redaction.
 */
export function createLogger(options: CreateLoggerOptions): AtlasLogger {
  const loggerOptions: pino.LoggerOptions = {
    level: options.level ?? process.env.LOG_LEVEL ?? 'info',
    base: { service: options.service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: REDACTED,
    },
    serializers: {
      err: (err) => redactValue(err),
      error: (err) => redactValue(err),
    },
    formatters: {
      log(obj) {
        return redactValue(obj) as Record<string, unknown>;
      },
    },
    hooks: {
      logMethod(inputArgs, method) {
        const sanitizedArgs = inputArgs.map((arg) => redactValue(arg)) as Parameters<typeof method>;
        method.apply(this, sanitizedArgs);
      },
    },
  };

  return options.destination ? pino(loggerOptions, options.destination) : pino(loggerOptions);
}
