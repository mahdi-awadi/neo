// Syntax grammars are optional. Import this module only when a visible block needs colour.
import type { LanguageFn } from "highlight.js";
import type { BlockLanguage } from "./code-blocks";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const LANGS = { bash, css, diff, dockerfile, go, ini, javascript, json, markdown, python, sql, typescript, xml, yaml } satisfies Record<BlockLanguage, LanguageFn>;
for (const [name, def] of Object.entries(LANGS)) hljs.registerLanguage(name, def);

export function highlight(text: string, language: BlockLanguage): string {
  return hljs.highlight(text, { language, ignoreIllegals: true }).value;
}
