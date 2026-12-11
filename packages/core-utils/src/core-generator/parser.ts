/* eslint-disable no-console */
import type { OpenAPIObject } from "openapi3-ts/oas31";

import { promises as fs } from "fs";
import yaml from "js-yaml";

import {
  convertOpenAPI30to31,
  convertToOpenAPI31,
  isOpenAPI20,
  isOpenAPI30,
  isOpenAPI31,
} from "./converter.js";

/**
 * Parses an OpenAPI specification from a file path or URL and converts it to OpenAPI 3.1
 */
export async function parseOpenAPI(
  filePathOrUrl: string,
): Promise<OpenAPIObject> {
  const content = await fetchOpenAPIContent(filePathOrUrl);
  const parsed = parseOpenAPIDocument(content, filePathOrUrl);
  return await convertParsedOpenAPI(parsed);
}

/**
 * Fetches OpenAPI or JSON Schema content from a URL or local file path.
 */
export async function fetchOpenAPIContent(
  filePathOrUrl: string,
): Promise<string> {
  if (isUrl(filePathOrUrl)) {
    console.log(`🌐 Fetching OpenAPI specification from: ${filePathOrUrl}`);
    const response = await fetch(filePathOrUrl);
    if (!response.ok) {
      throw new Error(
        `Failed to fetch from ${filePathOrUrl}: ${response.status} ${response.statusText}`,
      );
    }
    return await response.text();
  }
  return await fs.readFile(filePathOrUrl, "utf-8");
}

/**
 * Parses raw OpenAPI or JSON Schema text using `filePathOrUrl` to infer format.
 */
export function parseOpenAPIDocument(
  content: string,
  filePathOrUrl: string,
): unknown {
  const extension = getFileExtension(filePathOrUrl);
  let parsed: unknown;

  if (extension === "yaml" || extension === "yml") {
    parsed = yaml.load(content);
  } else if (extension === "json") {
    parsed = JSON.parse(content);
  } else if (isUrl(filePathOrUrl)) {
    // For URLs without clear extension, try to parse as YAML first, then JSON
    try {
      parsed = yaml.load(content);
    } catch {
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new Error(
          `Unable to parse content from ${filePathOrUrl} as YAML or JSON`,
        );
      }
    }
  } else {
    throw new Error(`Unsupported file extension: ${extension}`);
  }

  return parsed;
}

export async function convertParsedOpenAPI(
  parsed: unknown,
): Promise<OpenAPIObject> {
  if (isOpenAPI20(parsed)) {
    console.log(
      "🔄 Detected OpenAPI 2.0 (Swagger) specification, converting to 3.1.0...",
    );
    const converted = await convertToOpenAPI31(parsed);
    console.log("✅ Successfully converted from OpenAPI 2.0 to 3.1.0");
    return converted;
  }

  if (isOpenAPI30(parsed)) {
    console.log(
      "🔄 Detected OpenAPI 3.0.x specification, converting to 3.1.0...",
    );
    const converted = convertOpenAPI30to31(parsed);
    console.log("✅ Successfully converted to OpenAPI 3.1.0");
    return converted;
  }

  if (isOpenAPI31(parsed)) {
    console.log(
      "✅ OpenAPI 3.1.x specification detected, no conversion needed",
    );
    return parsed;
  }

  console.warn("⚠️ Unknown OpenAPI version, proceeding without conversion");
  return parsed as OpenAPIObject;
}

export function hasExternalRefPointers(document: unknown): boolean {
  const stack: unknown[] = [document];
  const visited = new Set<object>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") {
      continue;
    }
    if (visited.has(current)) {
      continue;
    }

    visited.add(current);

    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }

    const ref = Reflect.get(current, "$ref");
    if (typeof ref === "string" && isExternalRefPointer(ref)) {
      return true;
    }

    stack.push(...Object.values(current));
  }

  return false;
}

function isExternalRefPointer(ref: string): boolean {
  return ref !== "" && !ref.startsWith("#");
}

/**
 * Extracts file extension from a path or URL
 */
function getFileExtension(input: string): string | undefined {
  // For URLs, check Content-Type or URL path
  if (isUrl(input)) {
    const url = new URL(input);
    const pathname = url.pathname;
    return pathname.split(".").pop()?.toLowerCase();
  } else {
    return input.split(".").pop()?.toLowerCase();
  }
}

/**
 * Checks if the input string is a valid URL
 */
function isUrl(input: string): boolean {
  try {
    new URL(input);
    return true;
  } catch {
    return false;
  }
}
