/**
 * API HTTP de Requests: una app de Hono dentro de una sola función Lambda. La misma app corre en las
 * pruebas con `app.request()` y un almacén en memoria. La identidad viene del autorizador, nunca del cliente.
 */
import {
  type EntornoIdentidad,
  IdSchema,
  crearApp,
  exigirIdentidad,
  noEncontrado,
  parsear,
  requiereSesion,
} from "@adogtame/shared";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { aceptarAdopcion, cancelarAdopcion, listarMias, listarRecibidas, rechazarAdopcion, solicitarAdopcion } from "./adopciones.js";
import type { Dependencias } from "./deps.js";
import { publicarPendientes } from "./lib/outbox.js";
import { rutasVerificacion } from "./rutas-verificacion.js";

export type Env = EntornoIdentidad;

const solicitudAdopcionSchema = z.object({
  idPerro: IdSchema,
  confirmacion: z.literal(true, { error: "Debes confirmar la solicitud." }),
});

/** Cuerpo JSON; uno ausente o ilegible se trata como vacío y falla la validación del esquema. */
export const cuerpoJson = (c: Context) => c.req.json().catch(() => ({}));

/** Id de la ruta: si no es un UUID no puede existir (misma respuesta que un recurso inexistente). */
export const idDeRuta = (c: Context) => {
  const id = IdSchema.safeParse(c.req.param("id"));
  if (!id.success) throw noEncontrado("La solicitud no existe.");
  return id.data;
};

export const createApp = (dep: Dependencias) => {
  // `crearApp` ya comprueba el Origin contra CSRF (orígenes de la web).
  const app = crearApp<Env>("requests");

  // Tras responder se envían los eventos pendientes del outbox (no hay tarea programada).
  app.use(
    "*",
    createMiddleware<Env>(async (c, next) => {
      await next();
      if (c.req.path !== "/health") await publicarPendientes(dep);
    }),
  );

  app.get("/health", (c) => c.json({ service: "requests", stage: dep.stage ?? "unknown", status: "ok" }));

  const ctx = (c: Context<Env>) => ({ requestId: c.var.requestId });

  // ----- Adopciones (adog_MS.md §5.3) -----
  app.post("/adoptions", requiereSesion<Env>(), async (c) => {
    const { idPerro } = parsear(solicitudAdopcionSchema, await cuerpoJson(c));
    return c.json(await solicitarAdopcion(dep, exigirIdentidad(c), idPerro, ctx(c)), 201);
  });
  app.get("/adoptions/mine", requiereSesion<Env>(), async (c) => c.json(await listarMias(dep, exigirIdentidad(c), ctx(c))));
  app.get("/adoptions/received", requiereSesion<Env>(), async (c) => c.json(await listarRecibidas(dep, exigirIdentidad(c), ctx(c))));
  app.post("/adoptions/:id/cancel", requiereSesion<Env>(), async (c) => {
    await cancelarAdopcion(dep, exigirIdentidad(c), idDeRuta(c));
    return c.body(null, 204);
  });
  app.post("/adoptions/:id/accept", requiereSesion<Env>(), async (c) => {
    await aceptarAdopcion(dep, exigirIdentidad(c), idDeRuta(c));
    return c.body(null, 204);
  });
  app.post("/adoptions/:id/reject", requiereSesion<Env>(), async (c) => {
    await rechazarAdopcion(dep, exigirIdentidad(c), idDeRuta(c));
    return c.body(null, 204);
  });

  rutasVerificacion(app, dep);
  return app;
};
