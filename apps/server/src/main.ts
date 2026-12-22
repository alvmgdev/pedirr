import { completeOpenApi } from "./openapi";
import "reflect-metadata";
import { static as staticFiles, Request, Response, NextFunction } from "express";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ValidationPipe } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { AppModule } from "./app.module";
import { appVersion, port, required, trustProxy } from "./config";
import { logger } from "./infrastructure";
import { environmentPrefix } from "./tenants";

async function bootstrap() {
  required("DATABASE_URL");
  required("REDIS_URL");
  const trust = trustProxy();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: false,
    abortOnError: false,
  });
  if (trust !== false) {
    // Client addresses (rate limits) come from X-Forwarded-For set by these proxies.
    app.set("trust proxy", trust);
  }
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          // Browsers ask Hub for events outside Pedirr's copy (apps/web/src/hub.ts).
          connectSrc: ["'self'", "https://sportarr.net"],
          imgSrc: ["'self'", "data:", "https:", "http:"],
          upgradeInsecureRequests: null,
        },
      },
    }),
  );
  app.use(cookieParser());
  // Resellers' API lives under /<code>/api/...; this keeps the code and continues as /api/...
  app.use(environmentPrefix);
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.enableShutdownHooks();
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle("Pedirr API")
      .setDescription("Sports content requests and moderation")
      .setVersion(appVersion)
      .build(),
  );
  completeOpenApi(document, required("APP_ORIGIN"));
  SwaggerModule.setup("api/docs", app, document, { jsonDocumentUrl: "api/openapi.json" });
  const webRoot = resolve(__dirname, "../../web/dist");
  if (existsSync(resolve(webRoot, "index.html"))) {
    app.use(staticFiles(webRoot, { index: false }));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method === "GET" && !req.path.startsWith("/api") && req.accepts("html")) {
        res.setHeader("Cache-Control", "no-store");
        res.sendFile(resolve(webRoot, "index.html"));
      } else {
        next();
      }
    });
  }
  await app.listen(port(), "0.0.0.0");
  logger.info({ port: port(), trustProxy: trust }, "Pedirr API listening");
}
bootstrap().catch(() => {
  logger.fatal({ code: "API_STARTUP_FAILED" }, "Startup failed");
  process.exit(1);
});
