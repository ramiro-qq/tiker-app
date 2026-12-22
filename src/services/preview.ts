import { EngineSession } from '../features/preview/session';
import { createEngine } from '../features/preview/engines/registry';
import { validateSize } from '../features/preview/format';
import { closeFile, openContentFile, openFile } from './files';
export class PreviewSession extends EngineSession {
  constructor() { super({ createEngine, validateSize, closeFile, openFile }); }
  startContent(content: string, name: string, host: Parameters<EngineSession['startFile']>[1], onFile: Parameters<EngineSession['startFile']>[2]) {
    return this.startFile(() => openContentFile(content, name), host, onFile);
  }
}
