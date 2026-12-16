import { exigirIdentidad, requiereRol, requiereSesion, validacion } from "@adogtame/shared";
import type { Hono } from "hono";
import { type Env, cuerpoJson, idDeRuta } from "./app.js";
import type { Dependencias } from "./deps.js";
import {
  aprobarVerificacion,
  listarPendientes,
  miVerificacion,
  rechazarVerificacion,
  solicitarRefugio,
  solicitarRescatista,
  subirFotoTemporal,
} from "./verificaciones.js";

/** Rutas del módulo de verificación (adog_MS.md §5.4). */
export const rutasVerificacion = (app: Hono<Env>, dep: Dependencias) => {
  const ctx = (c: { var: { requestId: string } }) => ({ requestId: c.var.requestId });

  // Visitante (sin sesión); la web envía JSON. No crea cuenta ni pide contraseña.
  app.post("/verifications/shelter", async (c) => c.json(await solicitarRefugio(dep, await cuerpoJson(c), ctx(c)), 201));

  // Foto opcional del formulario del refugio: se guarda en `tmp/` y su clave va en `fotoClave`.
  app.post("/verifications/shelter/photo", async (c) => {
    const forma = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const archivo = forma.foto;
    if (!(archivo instanceof File)) throw validacion("Adjunta la foto en el campo «foto».");
    return c.json(await subirFotoTemporal(dep, new Uint8Array(await archivo.arrayBuffer())), 201);
  });

  app.post("/verifications/rescuer", requiereRol<Env>("MIEMBRO"), async (c) => c.json(await solicitarRescatista(dep, exigirIdentidad(c)), 201));
  app.get("/verifications/mine", requiereSesion<Env>(), async (c) => c.json(await miVerificacion(dep, exigirIdentidad(c))));
  app.get("/verifications", requiereRol<Env>("ADMINISTRADOR"), async (c) => c.json(await listarPendientes(dep, ctx(c))));
  app.post("/verifications/:id/approve", requiereRol<Env>("ADMINISTRADOR"), async (c) => {
    await aprobarVerificacion(dep, exigirIdentidad(c), idDeRuta(c), ctx(c));
    return c.body(null, 204);
  });
  app.post("/verifications/:id/reject", requiereRol<Env>("ADMINISTRADOR"), async (c) => {
    await rechazarVerificacion(dep, exigirIdentidad(c), idDeRuta(c), ctx(c));
    return c.body(null, 204);
  });
};
