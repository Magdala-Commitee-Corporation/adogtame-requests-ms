import { crearConsumidor } from "../eventos.js";
import { dependenciasReales } from "./dependencias.js";

// Consume los eventos de Dogs y Auth y los correos que el propio Requests solicitó (adog_MS.md §5.6).
export const handler = crearConsumidor(dependenciasReales());
