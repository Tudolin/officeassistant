import { app } from 'electron';
import fs from 'fs';
import path from 'path';

/**
 * Everything the portable build reads or writes lives next to its .exe, so it
 * runs from an unzipped folder (or a pen drive) without an installer, admin
 * rights or anything left in %APPDATA%.
 *
 * Imported first by main.ts on purpose: config.ts creates its settings store
 * the moment it is imported, under app.getPath('userData'), so that path has
 * to be redirected before anything else loads.
 */
export const baseDir = app.isPackaged ? path.dirname(process.execPath) : process.cwd();
export const dataDir = path.join(baseDir, 'data');
export const transcriptsDir = path.join(baseDir, 'Transcricoes');
export const whisperDir = path.join(baseDir, 'whisper');

fs.mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);
