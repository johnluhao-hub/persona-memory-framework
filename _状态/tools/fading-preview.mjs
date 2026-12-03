#!/usr/bin/env node
// Explicit local candidate preview. Never reads live personality/history or calls a model.
import fs from 'node:fs';
import {anchorReviewTargets} from './runtime/fuzzy-anchors.mjs';
const args=process.argv.slice(2);
if(args.length!==2||args[0]!=='--file')throw Error('usage: node fading-preview.mjs --file <memory-or-draft.json>');
const value=JSON.parse(fs.readFileSync(args[1],'utf8').replace(/^\uFEFF/,''));
console.log(JSON.stringify({kind:'candidate-preview',notActualInjection:true,preview:Array.isArray(value.events)?anchorReviewTargets(value):anchorReviewTargets({schema:2,events:[{memory:value}]})[0]},null,2));
