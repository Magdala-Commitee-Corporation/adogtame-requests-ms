/// <reference path="./.sst/platform/config.d.ts" />

const ROOT_DOMAIN = "vieerr.xyz";
const SERVICE = "requests";

export default $config({
  app(input) {
    return {
      name: "adogtame-requests",
      removal: input?.stage === "prod" ? "retain" : "remove",
      protect: input?.stage === "prod",
      home: "aws",
      providers: {
        aws: { profile: process.env.CI ? undefined : "bier-personal", region: "us-east-1" },
      },
    };
  },
  async run() {
    const isProd = $app.stage === "prod";
    const base = isProd ? `adogtame.${ROOT_DOMAIN}` : `${$app.stage}.adogtame.${ROOT_DOMAIN}`;

    const api = new sst.aws.ApiGatewayV2("Api", {
      domain: { name: `${SERVICE}-api.${base}`, dns: sst.aws.dns() },
      transform: {
        // RNF-23: 50 requests/s with bursts of 100; API Gateway answers 429 above that.
        stage: (args) => {
          args.defaultRouteSettings = {
            ...args.defaultRouteSettings,
            throttlingRateLimit: 50,
            throttlingBurstLimit: 100,
          };
        },
      },
    });

    // Single table (adog_MS.md §5.2, README "Diseño de datos"): requests, locks, events done and the outbox.
    // On-demand billing. `expiraEn` is the native TTL (processed-event markers, sent outbox items).
    const table = new sst.aws.Dynamo("Requests", {
      fields: {
        pk: "string",
        sk: "string",
        pendiente: "string",
        fecha: "string",
        gsi1pk: "string",
        gsi1sk: "string",
        gsi2pk: "string",
        gsi2sk: "string",
        gsi3pk: "string",
        gsi3sk: "string",
        gsi4pk: "string",
        gsi4sk: "string",
      },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
      globalIndexes: {
        Pendientes: { hashKey: "pendiente", rangeKey: "fecha" },
        PorSolicitante: { hashKey: "gsi1pk", rangeKey: "gsi1sk" },
        PorPublicador: { hashKey: "gsi2pk", rangeKey: "gsi2sk" },
        PendientesPorPerro: { hashKey: "gsi3pk", rangeKey: "gsi3sk" },
        ColaVerificacion: { hashKey: "gsi4pk", rangeKey: "gsi4sk" },
      },
      ttl: "expiraEn",
    });

    const topicArn = (publisher: string) =>
      aws.ssm.getParameterOutput({
        name: `/adogtame/${$app.stage}/topics/${publisher}-events-arn`,
      }).value;

    // Optional parameters of the other services (PLAN.md, phase 2): a missing one does not fail the
    // deploy; at runtime the call answers DEPENDENCIA_NO_DISPONIBLE.
    const ssm = await aws.ssm.getParametersByPath({ path: `/adogtame/${$app.stage}`, recursive: true, withDecryption: false });
    const param = (name: string): string | undefined => ssm.values[ssm.names.indexOf(`/adogtame/${$app.stage}/${name}`)];

    const requestsEventsTopicArn = topicArn("requests");
    const webBase = `https://${base}`;
    const photosBucket = param("photos-bucket-name");
    const emailIdentityArn = param("email/identity-arn");
    const authFn = param("auth/internal-fn");
    const authFnArn = param("auth/internal-fn-arn");
    const dogsFn = param("dogs/internal-fn");
    const dogsFnArn = param("dogs/internal-fn-arn");

    const environment = {
      STAGE: $app.stage,
      REQUESTS_TABLE: table.name,
      WEB_BASE_URL: webBase,
      REQUESTS_EVENTS_TOPIC_ARN: requestsEventsTopicArn,
      ...(photosBucket ? { PHOTOS_BUCKET: photosBucket } : {}),
      ...(authFn ? { INTERNAL_FN_AUTH: authFn } : {}),
      ...(dogsFn ? { INTERNAL_FN_DOGS: dogsFn } : {}),
    };
    const invokePermissions = [authFnArn, dogsFnArn]
      .filter((arn): arn is string => !!arn)
      .map((arn) => ({ actions: ["lambda:InvokeFunction"], resources: [arn] }));
    const photoPermissions = photosBucket
      ? [{ actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"], resources: [`arn:aws:s3:::${photosBucket}/*`] }]
      : [];

    // Session authorizer from Auth (ADO-18): it always authorizes and hands over the identity.
    const authorizerArn = aws.ssm.getParameterOutput({ name: `/adogtame/${$app.stage}/auth/authorizer-arn` }).value;
    const session = api.addAuthorizer({
      name: "Session",
      lambda: { function: authorizerArn, identitySources: [], ttl: "0 seconds", payload: "2.0", response: "simple" },
    });

    // Internal operations (adog_MS.md §5.5): invoked by Dogs and Auth, not behind API Gateway.
    const internalFn = new sst.aws.Function("Internal", {
      handler: "src/handlers/internal.handler",
      timeout: "30 seconds",
      link: [table],
      environment,
    });
    new aws.ssm.Parameter("InternalFunctionName", {
      name: `/adogtame/${$app.stage}/requests/internal-fn`,
      type: "String",
      value: internalFn.name,
    });
    new aws.ssm.Parameter("InternalFunctionArn", {
      name: `/adogtame/${$app.stage}/requests/internal-fn-arn`,
      type: "String",
      value: internalFn.arn,
    });

    // One function for the whole HTTP API (Hono). Public functions: 30 s (adog_ARCH.md §4.4).
    api.route(
      "$default",
      {
        handler: "src/handlers/api.handler",
        timeout: "30 seconds",
        link: [table],
        environment,
        permissions: [{ actions: ["sns:Publish"], resources: [requestsEventsTopicArn] }, ...invokePermissions, ...photoPermissions],
      },
      { auth: { lambda: session.id } },
    );

    // Events (adog_ARCH.md §4.2): one queue per consumer, DLQ after 5 attempts.
    // Consumers time out at 60 s; SQS hides a message for 6x that time.
    const eventsDlq = new sst.aws.Queue("EventsDlq");
    const events = new sst.aws.Queue("Events", {
      visibilityTimeout: "6 minutes",
      dlq: { queue: eventsDlq.arn, retry: 5 },
    });
    events.subscribe({
      handler: "src/handlers/events.handler",
      timeout: "60 seconds",
      link: [table],
      environment: { ...environment, EMAIL_LOG_LINKS: isProd ? "false" : "true", EMAIL_SENDER: param("email/sender") ?? "" },
      permissions: [
        ...(emailIdentityArn ? [{ actions: ["ses:SendEmail"], resources: [emailIdentityArn] }] : []),
        ...invokePermissions,
      ],
    });
    sst.aws.SnsTopic.get("DogsEvents", topicArn("dogs")).subscribeQueue("DogsEventsToQueue", events, {
      filter: { tipo: ["PerroAdoptado", "PerroEliminado"] },
    });
    sst.aws.SnsTopic.get("AuthEvents", topicArn("auth")).subscribeQueue("AuthEventsToQueue", events, {
      filter: { tipo: ["CuentaEliminada"] },
    });
    sst.aws.SnsTopic.get("RequestsEvents", topicArn("requests")).subscribeQueue("RequestsEventsToQueue", events, {
      filter: { tipo: ["CorreoSolicitado"] },
    });

    return { table: table.name, api: api.url, eventsQueue: events.url, eventsDlq: eventsDlq.url };
  },
});
