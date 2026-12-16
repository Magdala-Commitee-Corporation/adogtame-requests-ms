import type { Hono } from "hono";
import type { Dependencias } from "./deps.js";
import type { Env } from "./app.js";

/** Rutas del módulo de verificación (adog_MS.md §5.4). Se completan en la rama de verificación. */
export const rutasVerificacion = (_app: Hono<Env>, _dep: Dependencias) => {};
