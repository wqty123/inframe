#!/usr/bin/env node
// Small launcher probe: print 1/0 for the persisted focus-proxy setting so
// start-newtype.ps1 can apply the same builder semantics to the daemon env.
import { readSpatialInkEditFocusProxySetting } from '../dist/src/native-layer1-launch-env.js';
console.log(readSpatialInkEditFocusProxySetting(process.env) ? '1' : '0');
