import { describe, it, expect, beforeEach, mock, spyOn } from 'bun:test';
import { ModelReportOrchestrator } from '@/reports/model-report-orchestrator';
import { Model } from '@/core/model';
import { Element } from '@/core/element';
import { Relationships } from '@/core/relationships';
import { Manifest } from '@/core/manifest';
import type { Relationship } from '@/core/relationships';
import * as fs from 'fs/promises';

describe('ModelReportOrchestrator', () => {
  let model: Model;

  const createMockModel = (relationships: Relationship[] = []): Model => {
    const manifest = new Manifest({
      name: 'test-model',
      version: '1.0.0',
      description: 'Test model',
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
    });
    const testModel = new Model('/test/path', manifest);
    testModel.relationships = new Relationships(relationships);
    return testModel;
  };

  beforeEach(() => {
    model = createMockModel();
  });

  describe('reportOrchestrator integration', () => {
    it('should create orchestrator with model and path', () => {
      const orchestrator = new ModelReportOrchestrator(model, '/test/path');
      expect(orchestrator).toBeDefined();
    });

    it('should write to documentation-robotics/ by default and to outDir when given', () => {
      expect(new ModelReportOrchestrator(model, '/test/path').outDir).toBe('/test/path/documentation-robotics');
      expect(new ModelReportOrchestrator(model, '/test/path', '/elsewhere').outDir).toBe('/elsewhere');
    });
  });

  describe('regenerateAll() error handling', () => {
    it('should propagate mkdir errors to caller', async () => {
      const orchestrator = new ModelReportOrchestrator(model, '/test/path');
      const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';

      const mkdirSpy = spyOn(fs, 'mkdir').mockImplementation(() => Promise.reject(error));

      try {
        await orchestrator['regenerateAll']();
        expect(true).toBe(false); // Should not reach here
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('EACCES');
      }
      mkdirSpy.mockRestore();
    });

    it('should propagate disk full errors (ENOSPC)', async () => {
      const orchestrator = new ModelReportOrchestrator(model, '/test/path');
      const error = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
      error.code = 'ENOSPC';

      const mkdirSpy = spyOn(fs, 'mkdir').mockImplementation(() => Promise.reject(error));

      try {
        await orchestrator['regenerateAll']();
        expect(true).toBe(false); // Should not reach here
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ENOSPC');
      }
      mkdirSpy.mockRestore();
    });
  });

  describe('generateLayerReport() error handling', () => {
    it('should throw on data collection error without attempting write', async () => {
      const orchestrator = new ModelReportOrchestrator(model, '/test/path');
      const collectionError = new Error('Corrupted model data');

      // Mock the collector to throw
      const collectorSpy = spyOn(orchestrator['collector'], 'collectLayerData').mockImplementation(() => {
        throw collectionError;
      });

      // Mock fs.writeFile - should not be called
      const writeFileSpy = spyOn(fs, 'writeFile').mockImplementation(() => Promise.reject(new Error('Should not be called')));

      try {
        await orchestrator['generateLayerReport']('api');
        expect(true).toBe(false); // Should not reach here
      } catch (err) {
        expect((err as Error).message).toContain('programming error or corrupted model');
        expect(writeFileSpy).not.toHaveBeenCalled();
      }

      collectorSpy.mockRestore();
      writeFileSpy.mockRestore();
    });

    it('should propagate write errors instead of swallowing them', async () => {
      const orchestrator = new ModelReportOrchestrator(model, '/test/path');
      const writeError = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
      writeError.code = 'ENOSPC';

      // Mock collector to succeed
      const collectorSpy = spyOn(orchestrator['collector'], 'collectLayerData').mockImplementation(() => ({
        layerName: 'api',
        elements: [],
        relationships: [],
      }));

      // Mock generator to succeed
      const generatorSpy = spyOn(orchestrator['generator'], 'generate').mockImplementation(() => 'test markdown');

      // Mock fs.writeFile to throw
      const writeFileSpy = spyOn(fs, 'writeFile').mockImplementation(() => Promise.reject(writeError));

      try {
        await orchestrator['generateLayerReport']('api');
        expect(true).toBe(false); // Should not reach here
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe('ENOSPC');
      }

      collectorSpy.mockRestore();
      generatorSpy.mockRestore();
      writeFileSpy.mockRestore();
    });

    it('should distinguish programming errors from filesystem errors', async () => {
      const orchestrator = new ModelReportOrchestrator(model, '/test/path');
      const typeError = new TypeError('Cannot read property of undefined');

      // Mock collector to throw TypeError (programming error)
      const collectorSpy = spyOn(orchestrator['collector'], 'collectLayerData').mockImplementation(() => {
        throw typeError;
      });

      try {
        await orchestrator['generateLayerReport']('api');
        expect(true).toBe(false); // Should not reach here
      } catch (err) {
        // Verify the error message indicates programming error
        expect((err as Error).message).toContain('programming error or corrupted model');
      }

      collectorSpy.mockRestore();
    });
  });
});
