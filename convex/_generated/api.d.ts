/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as agents from "../agents.js";
import type * as byoa from "../byoa.js";
import type * as crons from "../crons.js";
import type * as help from "../help.js";
import type * as http from "../http.js";
import type * as lib from "../lib.js";
import type * as noplace from "../noplace.js";
import type * as prompt from "../prompt.js";
import type * as spare from "../spare.js";
import type * as track from "../track.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  agents: typeof agents;
  byoa: typeof byoa;
  crons: typeof crons;
  help: typeof help;
  http: typeof http;
  lib: typeof lib;
  noplace: typeof noplace;
  prompt: typeof prompt;
  spare: typeof spare;
  track: typeof track;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
