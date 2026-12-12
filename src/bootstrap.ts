import { INestApplication } from '@nestjs/common';
import { raw } from 'express';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { Server, ServerOptions } from 'socket.io';
import { SwaggerModule } from '@nestjs/swagger';
import type { Logger } from 'pino';
import { LOGGER, createHttpLogger } from './common/logging/logger';
import { PinoLoggerService } from './common/logging/pino-logger.service';
import { requestIdMiddleware } from './common/request-context/request-id.middleware';
import { ConfigService } from './config/config.service';
import { buildOpenApiDocument } from './docs/openapi-document';
import { CustomerSiteService } from './modules/customers/customer-site.service';

type CorsOrigin = (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => void;

/**
 * The configured staff origins, plus every active workspace's customer site. An origin that is neither gets
 * no CORS headers at all; so does every origin if the site lookup fails. Used by the HTTP routes and the socket.
 */
export function corsOrigin(app: INestApplication): CorsOrigin {
  const origins = app.get(ConfigService).get('CORS_ORIGINS');
  const customerSites = app.get(CustomerSiteService);
  return (origin, callback) => {
    if (!origin || origins.includes(origin)) {
      callback(null, Boolean(origin));
      return;
    }
    void customerSites.isCustomerSite(origin).then(
      (allowed) => callback(null, allowed),
      () => callback(null, false),
    );
  };
}

/** Socket.IO on the application's HTTP server, with the API's CORS rule. */
class ChatIoAdapter extends IoAdapter {
  constructor(
    app: INestApplication,
    private readonly origin: CorsOrigin,
  ) {
    super(app);
  }

  override createIOServer(port: number | undefined, options?: ServerOptions): Server {
    // Nest passes the gateway's options for every gateway; without them there is no server to configure.
    const cors = { origin: this.origin, credentials: false };
    return super.createIOServer(port, options ? { ...options, cors } : options);
  }
}

/**
 * Everything that configures the HTTP application, applied identically by
 * `main.ts` and by end-to-end tests. Anything added here is covered by the
 * tests; anything added in `main.ts` alone is not.
 */
export function configureApp(app: INestApplication): void {
  app.useLogger(app.get(PinoLoggerService));

  // Behind a reverse proxy every socket address is the proxy's. This makes
  // req.ip (and so @Ip()) the client's, for exactly this many hops.
  const config = app.get(ConfigService);
  (app as NestExpressApplication).set('trust proxy', config.get('TRUST_PROXY_HOPS'));

  app.enableCors({ origin: corsOrigin(app), credentials: false, maxAge: 600 });
  // The chat socket answers the same origins as the HTTP routes.
  app.useWebSocketAdapter(new ChatIoAdapter(app, corsOrigin(app)));

  // Webhook signatures cover the exact bytes sent, so these routes get the raw body (a Buffer),
  // before Nest's JSON parser, which skips a request that is already parsed.
  app.use('/webhooks/payments', raw({ type: '*/*', limit: '1mb' }));
  app.use('/webhooks/couriers', raw({ type: '*/*', limit: '1mb' }));

  // Order matters: the request logger reads the context the first one creates.
  app.use(requestIdMiddleware);
  app.use(createHttpLogger(app.get<Logger>(LOGGER)));

  // Built on first request, once every module is initialised.
  if (config.get('API_DOCS')) {
    SwaggerModule.setup('docs', app, () => buildOpenApiDocument(app), {
      jsonDocumentUrl: 'docs/openapi.json',
      swaggerOptions: { persistAuthorization: true },
    });
  }

  // SIGTERM (every deploy and spin-down on Render) and SIGINT close the
  // application: queue consumers wait for active jobs, then the database pool
  // and Redis disconnect.
  app.enableShutdownHooks();
}
