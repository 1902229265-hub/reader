import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier) &&
      context.parentURL
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(tsCandidate)) {
        return {
          url: pathToFileURL(tsCandidate).href,
          shortCircuit: true,
        };
      }
      const tsxCandidate = path.resolve(parentDir, `${specifier}.tsx`);
      if (fs.existsSync(tsxCandidate)) {
        return {
          url: pathToFileURL(tsxCandidate).href,
          shortCircuit: true,
        };
      }
      const indexTsCandidate = path.resolve(parentDir, specifier, 'index.ts');
      if (fs.existsSync(indexTsCandidate)) {
        return {
          url: pathToFileURL(indexTsCandidate).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
});
