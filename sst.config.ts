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
        aws: { profile: "bier-personal", region: "us-east-1" },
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

    // Public functions: 30 s (I0.2, adog_ARCH.md §4.4).
    api.route("GET /health", { handler: "src/handlers/health.handler", timeout: "30 seconds", environment: { STAGE: $app.stage } });

    // Events (adog_ARCH.md §4.2): one queue per consumer, DLQ after 5 attempts.
    // Consumers time out at 60 s; SQS hides a message for 6x that time.
    const topicArn = (publisher: string) =>
      aws.ssm.getParameterOutput({
        name: `/adogtame/${$app.stage}/topics/${publisher}-events-arn`,
      }).value;

    const eventsDlq = new sst.aws.Queue("EventsDlq");
    const events = new sst.aws.Queue("Events", {
      visibilityTimeout: "6 minutes",
      dlq: { queue: eventsDlq.arn, retry: 5 },
    });
    events.subscribe({ handler: "src/handlers/events.handler", timeout: "60 seconds" });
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
