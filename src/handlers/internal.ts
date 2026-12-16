import { crearInternal } from "../internal.js";
import { dependenciasReales } from "./dependencias.js";

export const handler = crearInternal(dependenciasReales());
