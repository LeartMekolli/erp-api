import { INestApplication, RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { MetadataScanner, ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { OpenAPIObject, OperationObject, ParameterObject, ReferenceObject, ResponsesObject, SchemaObject } from '@nestjs/swagger';
import { z } from 'zod';
import { ConfigService } from '../config/config.service';
import { CHAT_EVENT_COMPONENTS } from '../modules/chat/chat-events';
import { IDEMPOTENT_METHODS } from '../modules/idempotency/idempotency.interceptor';
import { ROUTE_MARKER } from '../modules/identity/route-markers';
import type { RouteMarker } from '../modules/identity/route-markers';
import { API_DOC, IDEMPOTENCY_NOTE } from './api-doc';
import type { ApiDocOptions, DocContext } from './api-doc';
import { zodToOpenApi } from './zod-openapi';

/** `ApiError` (`src/common/errors/api-error.ts`): a refusal with a `code` carries its extension members. */
const PROBLEM_SCHEMA: SchemaObject = {
  type: 'object',
  required: ['type', 'title', 'status'],
  properties: {
    type: { type: 'string', example: 'urn:problem:validation' },
    title: { type: 'string', example: 'Validation failed' },
    status: { type: 'integer', example: 400 },
    detail: { type: 'string' },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'message'],
        properties: {
          path: { type: 'string' },
          message: { type: 'string' },
          code: { type: 'string', description: 'What is wrong with this field, when a refusal names several kinds of problem.' },
        },
      },
    },
    code: { type: 'string', description: 'Names a refusal clients act on, such as `price_changed`.', example: 'price_changed' },
  },
  additionalProperties: true,
};

/** The chat socket is not a route, so its messages are described here and its shapes are components. */
const CHAT_SOCKET_DESCRIPTION = `## Chat socket

Socket.IO, namespace \`/chat\`, with the access token in \`handshake.auth.token\`. Wait for \`ready\` before sending anything.

- \`ready\` (server to client, once the socket is accepted): \`ChatReady\`.
- \`error\` (server to client, just before it disconnects the socket): \`ChatRefusal\`. \`unauthorized\` is a bad, expired or revoked token or an inactive person; \`forbidden\` a suspended workspace or a platform token; \`token_expired\` and \`revoked\` come from the 60-second re-check; \`unavailable\` is a failure on the server (try again later).
- \`event\` (server to client): \`ChatEvent\`, one of the event components.
- Acknowledgements of the client messages \`auth.refresh\` (\`{ token }\`), \`typing\` (\`{ conversation_id }\`) and \`presence.ping\`: \`ChatAck\`. \`invalid\` is a malformed body, \`forbidden\` a conversation the person cannot write to, \`unauthorized\` a refresh token that is bad, \`unavailable\` a failure on the server.`;

/** The chat socket's events are not routes, so they are documented as schemas: `ChatEvent` and one per event. */
function chatEventComponents(): Record<string, SchemaObject> {
  return Object.fromEntries(Object.entries(CHAT_EVENT_COMPONENTS).map(([name, schema]) => [name, zodToOpenApi(schema, 'output')]));
}

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid request',
  401: 'Missing or invalid token',
  403: 'Not allowed',
  404: 'Not found',
  409: 'Conflict with the current state',
  429: 'Too many attempts',
  503: 'An outside service failed; try again',
};

/** A route as the docs see it: where it lives and what its decorators say. */
export interface DocumentedRoute {
  /** OpenAPI form: `/files/{id}`. */
  path: string;
  /** Lowercase HTTP method: `get`, `post`, ... */
  method: string;
  status: number;
  marker: RouteMarker | undefined;
  doc: ApiDocOptions | undefined;
  handler: object;
}

function joinPath(...parts: string[]): string {
  const joined = parts
    .flatMap((part) => part.split('/'))
    .filter((segment) => segment !== '')
    .map((segment) => (segment.startsWith(':') ? `{${segment.slice(1)}}` : segment))
    .join('/');
  return `/${joined}`;
}

/** Every route the application's controllers declare, read from Nest's own metadata. */
export function collectRoutes(app: INestApplication): DocumentedRoute[] {
  const scanner = new MetadataScanner();
  const routes: DocumentedRoute[] = [];

  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: never[]) => object) | null;
      if (!controller) continue;
      const base = Reflect.getMetadata(PATH_METADATA, controller) as string | undefined;
      const prototype = controller.prototype as Record<string, unknown>;

      for (const name of scanner.getAllMethodNames(prototype)) {
        const handler = prototype[name] as object;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        if (path === undefined) continue;

        const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod;
        const method = RequestMethod[requestMethod].toLowerCase();
        const status =
          (Reflect.getMetadata(HTTP_CODE_METADATA, handler) as number | undefined) ??
          (requestMethod === RequestMethod.POST ? 201 : 200);
        const marker = (Reflect.getMetadata(ROUTE_MARKER, handler) ?? Reflect.getMetadata(ROUTE_MARKER, controller)) as
          | RouteMarker
          | undefined;
        const doc = Reflect.getMetadata(API_DOC, handler) as ApiDocOptions | undefined;

        routes.push({ path: joinPath(base ?? '', path), method, status, marker, doc, handler });
      }
    }
  }
  return routes;
}

function accessLine(marker: RouteMarker | undefined): string {
  switch (marker?.kind) {
    case 'public':
      return 'Access: public.';
    case 'authenticated':
      return 'Access: any signed-in user.';
    case 'permission':
      return `Access: permission \`${marker.permission}\`.`;
    case 'customer':
      return `Access: a person acting for the customer, at least \`${marker.role}\`.`;
    case 'partner':
      return marker.whileSuspended
        ? `Access: a person acting for the partner, at least \`${marker.role}\`, also while the partner is suspended.`
        : `Access: a person acting for the partner, at least \`${marker.role}\`; a suspended partner only reads.`;
    case 'partner_person':
      return 'Access: any partner person.';
    default:
      return 'Access: refused (the route has no access marker).';
  }
}

/** The header IdempotencyInterceptor reads, as its KEY_PATTERN checks it. */
const IDEMPOTENCY_KEY_HEADER: ParameterObject = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  schema: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[\\x21-\\x7E]{1,255}$' },
};

/**
 * IdempotencyInterceptor covers POSTs, PUTs and PATCHes made with a tenant token: tenant routes, not public
 * or platform ones.
 */
function isTenantWrite(route: DocumentedRoute): boolean {
  const { marker } = route;
  if (!IDEMPOTENT_METHODS.has(route.method.toUpperCase())) return false;
  return (
    marker?.kind === 'authenticated' ||
    marker?.kind === 'customer' ||
    marker?.kind === 'partner' ||
    marker?.kind === 'partner_person' ||
    (marker?.kind === 'permission' && !marker.permission.startsWith('platform.'))
  );
}

function fillOperation(operation: OperationObject, route: DocumentedRoute, ctx: DocContext): void {
  const { doc, marker } = route;
  const isPublic = marker?.kind === 'public';
  const idempotent = isTenantWrite(route);
  operation.tags = [route.path.split('/')[1] ?? 'api'];
  operation.security = isPublic ? [] : [{ bearer: [] }];
  if (doc) {
    operation.summary = doc.summary;
  }
  operation.description = [doc?.description, idempotent ? IDEMPOTENCY_NOTE : undefined, accessLine(marker)]
    .filter(Boolean)
    .join('\n\n');

  if (doc?.body) {
    const body = typeof doc.body === 'function' ? doc.body(ctx) : doc.body;
    operation.requestBody = {
      required: true,
      content: { 'application/json': { schema: zodToOpenApi(body) } },
    };
  } else {
    // Nest guesses an empty body from @Body(); without a schema, show none, so a missing one is noticed.
    delete operation.requestBody;
  }

  // Path parameters as Nest generated them. Query parameters come only from
  // `query`; headers read internally (such as Host) are not part of the API,
  // but the idempotency key a client sends is.
  const pathParameters = (operation.parameters ?? []).filter((parameter) => 'in' in parameter && parameter.in === 'path');
  // A parameter only the guard reads, such as a portal route's customerId, has no @Param for Nest to see.
  for (const match of route.path.matchAll(/\{(\w+)\}/g)) {
    const name = match[1];
    if (name && !pathParameters.some((parameter) => 'name' in parameter && parameter.name === name)) {
      pathParameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
    }
  }
  const queryShape: z.core.$ZodShape = doc?.query?.shape ?? {};
  const queryParameters = Object.entries(queryShape).map(([name, field]) => ({
    name,
    in: 'query' as const,
    required: !z.safeParse(field, undefined).success,
    schema: zodToOpenApi(field),
  }));
  operation.parameters = [...pathParameters, ...queryParameters, ...(idempotent ? [IDEMPOTENCY_KEY_HEADER] : [])];

  const responses: ResponsesObject = {
    [route.status]: doc?.response
      ? {
          description: 'Success',
          content: { 'application/json': { schema: zodToOpenApi(doc.response, 'output') } },
        }
      : { description: route.status === 204 ? 'No content' : 'Success' },
  };
  for (const other of doc?.responses ?? []) {
    responses[other.status] = { description: 'Success', content: { 'application/json': { schema: zodToOpenApi(other.schema, 'output') } } };
  }
  // Derived like access: any protected route can refuse the token (401) or the caller (403, also a
  // suspended tenant or the wrong kind of token), and a reused Idempotency-Key is a 409.
  const derived = [...(isPublic ? [] : [401, 403]), ...(idempotent ? [409] : [])];
  const coded = new Map<number, z.ZodType[]>();
  for (const error of doc?.errors ?? []) {
    if (typeof error === 'number') continue;
    coded.set(error.status, [...(coded.get(error.status) ?? []), error.schema]);
  }
  const listed = (doc?.errors ?? []).map((error) => (typeof error === 'number' ? error : error.status));
  const errors = [...new Set([...listed, ...derived])].sort((a, b) => a - b);
  const problem: ReferenceObject = { $ref: '#/components/schemas/Problem' };
  for (const status of errors) {
    const schemas = (coded.get(status) ?? []).map((schema) => zodToOpenApi(schema, 'output'));
    responses[status] = {
      description: ERROR_DESCRIPTIONS[status] ?? 'Error',
      content: { 'application/problem+json': { schema: schemas.length > 0 ? { anyOf: [...schemas, problem] } : problem } },
    };
  }
  operation.responses = responses;
}

/**
 * The OpenAPI document: paths from @nestjs/swagger, then every operation
 * filled from the route's `@ApiDoc`, its access marker and its status code.
 */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('ERP API')
    .setDescription(`Made-to-order production ERP. Log in, paste the access token into Authorize, then try any endpoint.\n\n${CHAT_SOCKET_DESCRIPTION}`)
    .setVersion('0.0.1')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'bearer')
    .build();
  const document = SwaggerModule.createDocument(app, config);
  document.components = {
    ...document.components,
    schemas: { ...document.components?.schemas, Problem: PROBLEM_SCHEMA, ...chatEventComponents() },
  };

  const ctx: DocContext = { fileMaxBytes: app.get(ConfigService).get('FILE_MAX_BYTES') };
  for (const route of collectRoutes(app)) {
    const operation = (document.paths[route.path] as Record<string, OperationObject> | undefined)?.[route.method];
    if (operation) {
      fillOperation(operation, route, ctx);
    }
  }
  return document;
}
