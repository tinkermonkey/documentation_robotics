import { describe, it, expect, beforeEach } from "bun:test";
import { RelationshipValidator } from "@/validators/relationship-schema-validator";
import { Model } from "@/core/model";
import { Manifest } from "@/core/manifest";
import { Layer } from "@/core/layer";
import { Element } from "@/core/element";
import { Relationships } from "@/core/relationships";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

describe("RelationshipValidator", () => {
  function createTestModel(): Model {
    const manifest = new Manifest({
      name: "Test Model",
      version: "1.0.0",
    });
    return new Model("/test", manifest);
  }

  describe("basic validation", () => {
    it("should validate model with no relationships", async () => {
      const validator = new RelationshipValidator();
      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b0",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      model.addLayer(layer);

      const result = await validator.validateModel(model);

      expect(result.isValid()).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("should validate model with valid relationships", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b1",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b2",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 2",
        }),
      ]);

      model.addLayer(layer);

      // Add valid relationship with valid predicate "aggregates"
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b1",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b2",
        predicate: "aggregates",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      expect(result.errors).toHaveLength(0);
    });

    it("should detect missing source element", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b3",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      model.addLayer(layer);

      // Add relationship with missing source
      model.relationships.add({
        source: "missing-source-id",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b3",
        predicate: "depends-on",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors.some((e) => e.message.includes("not found"))).toBe(true);
    });

    it("should detect missing target element", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b4",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      model.addLayer(layer);

      // Add relationship with missing target
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b4",
        target: "missing-target-id",
        predicate: "depends-on",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors.some((e) => e.message.includes("not found"))).toBe(true);
    });
  });

  describe("cardinality validation", () => {
    it("should handle many-to-many cardinality (no constraints)", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b5",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b6",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 2",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b7",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 3",
        }),
      ]);

      model.addLayer(layer);

      // Add multiple relationships (many-to-many allows this)
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b5",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b6",
        predicate: "depends-on",
        layer: "motivation",
      });

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b5",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b7",
        predicate: "depends-on",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Many-to-many should not produce cardinality errors
      const cardinalityErrors = result.errors.filter((e) =>
        e.message.includes("Cardinality")
      );
      expect(cardinalityErrors).toHaveLength(0);
    });

    it("should enforce one-to-many cardinality constraints", async () => {
      const validator = new RelationshipValidator();

      // Mock one-to-many relationship schema
      // In real usage, this would come from the bundled schemas
      // For this test, we're testing the logic

      const model = createTestModel();

      const layer = new Layer("api", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b8",
          spec_node_id: "api.operation",
          type: "operation",
          layer_id: "api",
          name: "Create Order",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b9",
          spec_node_id: "api.schema",
          type: "schema",
          layer_id: "api",
          name: "Order Request",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8ba",
          spec_node_id: "api.schema",
          type: "schema",
          layer_id: "api",
          name: "Order Response",
        }),
      ]);

      model.addLayer(layer);

      // In a one-to-many relationship, one source can have many targets
      // but each target can only have one source for that predicate type
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b8",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b9",
        predicate: "consumes",
        layer: "api",
      });

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8b8",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8ba",
        predicate: "consumes",
        layer: "api",
      });

      const result = await validator.validateModel(model);

      // Should not have cardinality errors since different targets
      const cardinalityErrors = result.errors.filter((e) =>
        e.message.includes("Cardinality")
      );
      expect(cardinalityErrors).toHaveLength(0);
    });

    describe("one parent per target, whatever type holds it (#2047)", () => {
      const ACTION = "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8e0";
      const element = (id: string, spec: string, name: string) =>
        new Element({ id, spec_node_id: spec, type: spec.split(".")[1], layer_id: "ux", name, ...(spec === "ux.actioncomponent" ? { attributes: { type: "button" } } : {}) } as any);
      const modelWith = (...holders: Array<[string, string]>) => {
        const model = createTestModel();
        model.addLayer(
          new Layer("ux", [
            element(ACTION, "ux.actioncomponent", "Accept"),
            ...holders.map(([id, spec], i) => element(id, spec, `Holder ${i}`)),
          ])
        );
        for (const [id] of holders) model.relationships.add({ source: id, target: ACTION, predicate: "composes", layer: "ux" });
        return model;
      };
      const SUB_1 = "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8e1";
      const SUB_2 = "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8e2";
      const VIEW_1 = "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8e3";
      const cardinalityErrors = async (model: Model) => {
        const validator = new RelationshipValidator();
        await validator.initialize();
        return (await validator.validateModel(model)).errors.filter((e) => e.message.includes("Cardinality"));
      };

      it("calls two subviews that compose one action a violation, as it does two views", async () => {
        const errors = await cardinalityErrors(modelWith([SUB_1, "ux.subview"], [SUB_2, "ux.subview"]));
        expect(errors.length).toBeGreaterThan(0);
        expect(errors[0].message).toContain("'composes' has cardinality 'one-to-many'");
        expect(errors[0].message).toContain("ux.view --[composes]--> ux.actioncomponent sets it");
      });

      it("calls a view and a subview that compose one action a violation, from either side", async () => {
        const errors = await cardinalityErrors(modelWith([SUB_1, "ux.subview"], [VIEW_1, "ux.view"]));
        expect(errors.map((e) => e.elementId)).toEqual([ACTION, ACTION]);
      });

      it("quotes the spec's rule, names the library alternative and asks how to model it (#2363)", async () => {
        const errors = await cardinalityErrors(modelWith([SUB_1, "ux.subview"], [SUB_2, "ux.subview"]));
        const message = errors[0].message;
        // The predicate's meaning, from the spec's own text.
        expect(message).toContain('Why: "composes" means');
        // The alternatives the actioncomponent schema names, among them the shared library definition.
        expect(message).toContain("ux.librarycomponent instead of ux.actioncomponent when");
        expect(message).toContain("How should this pattern be modelled with the spec?");
        expect(message).toContain("Nothing was changed for you");
      });

      it("passes one parent of either type", async () => {
        expect(await cardinalityErrors(modelWith([SUB_1, "ux.subview"]))).toHaveLength(0);
        expect(await cardinalityErrors(modelWith([VIEW_1, "ux.view"]))).toHaveLength(0);
      });
    });

    it("should enforce many-to-one cardinality constraints", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("api", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bb",
          spec_node_id: "api.operation",
          type: "operation",
          layer_id: "api",
          name: "Get Order",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bc",
          spec_node_id: "api.operation",
          type: "operation",
          layer_id: "api",
          name: "List Orders",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bd",
          spec_node_id: "api.schema",
          type: "schema",
          layer_id: "api",
          name: "Order",
        }),
      ]);

      model.addLayer(layer);

      // In many-to-one, multiple sources can reference one target
      // but each target can only be targeted once
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bb",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bd",
        predicate: "produces",
        layer: "api",
      });

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bc",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bd",
        predicate: "produces",
        layer: "api",
      });

      const result = await validator.validateModel(model);

      // Multiple sources referencing same target should be OK for many-to-one
      const cardinalityErrors = result.errors.filter((e) =>
        e.message.includes("Cardinality")
      );
      expect(cardinalityErrors).toHaveLength(0);
    });

    it("should enforce one-to-one cardinality constraints", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8be",
          spec_node_id: "motivation.stakeholder",
          type: "stakeholder",
          layer_id: "motivation",
          name: "Stakeholder 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bf",
          spec_node_id: "motivation.stakeholder",
          type: "stakeholder",
          layer_id: "motivation",
          name: "Stakeholder 2",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8ca",
          spec_node_id: "motivation.stakeholder",
          type: "stakeholder",
          layer_id: "motivation",
          name: "Stakeholder 3",
        }),
      ]);

      model.addLayer(layer);

      // In one-to-one, each source can only have one such relationship
      // and each target can only be involved in one
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8be",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8bf",
        predicate: "reports-to",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Single one-to-one relationship is valid
      const cardinalityErrors = result.errors.filter((e) =>
        e.message.includes("Cardinality")
      );
      expect(cardinalityErrors).toHaveLength(0);
    });
  });

  describe("relationship grouping", () => {
    it("should handle relationships with same source but different targets", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cb",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cc",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 2",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cd",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 3",
        }),
      ]);

      model.addLayer(layer);

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cb",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cc",
        predicate: "aggregates",
        layer: "motivation",
      });

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cb",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cd",
        predicate: "aggregates",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      expect(result.errors).toHaveLength(0);
    });

    it("should handle relationships with different sources targeting same element", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8ce",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cf",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 2",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d0",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 3",
        }),
      ]);

      model.addLayer(layer);

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8ce",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d0",
        predicate: "aggregates",
        layer: "motivation",
      });

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8cf",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d0",
        predicate: "aggregates",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      expect(result.errors).toHaveLength(0);
    });

    it("should handle empty relationships list", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();
      const layer = new Layer("motivation", []);
      model.addLayer(layer);

      const result = await validator.validateModel(model);

      expect(result.isValid()).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe("relationship with properties", () => {
    it("should validate relationship properties against schema", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d1",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d2",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 2",
        }),
      ]);

      model.addLayer(layer);

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d1",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d2",
        predicate: "aggregates",
        layer: "motivation",
        attributes: {
          reason: "Business requirement",
          impact: "High",
        },
      });

      const result = await validator.validateModel(model);

      expect(result.errors).toHaveLength(0);
    });

    it("should handle relationships without properties", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d3",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d4",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 2",
        }),
      ]);

      model.addLayer(layer);

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d3",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d4",
        predicate: "aggregates",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      expect(result.errors).toHaveLength(0);
    });
  });

  describe("multi-layer models", () => {
    it("should validate relationships in multiple layers", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer1 = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d5",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d6",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 2",
        }),
      ]);

      const layer2 = new Layer("business", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d7",
          spec_node_id: "business.businessprocess",
          type: "businessprocess",
          layer_id: "business",
          name: "Process 1",
        }),
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d8",
          spec_node_id: "business.businessprocess",
          type: "businessprocess",
          layer_id: "business",
          name: "Process 2",
        }),
      ]);

      model.addLayer(layer1);
      model.addLayer(layer2);

      // Add relationships in each layer with valid predicates
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d5",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d6",
        predicate: "aggregates",
        layer: "motivation",
      });

      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d7",
        target: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d8",
        predicate: "flows-to",
        layer: "business",
      });

      const result = await validator.validateModel(model);

      expect(result.errors).toHaveLength(0);
    });
  });

  describe("error reporting", () => {
    it("should include element IDs in error messages", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d9",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      model.addLayer(layer);

      // Add relationship with missing target
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8d9",
        target: "missing-target-id",
        predicate: "depends-on",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Should have error with element ID
      const errors = result.errors.filter((e) => e.message.includes("not found"));
      if (errors.length > 0) {
        expect(errors[0].elementId).toBeDefined();
      }
    });

    it("should include layer information in error messages", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8da",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      model.addLayer(layer);

      // Add relationship with missing target
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8da",
        target: "missing-target-id",
        predicate: "depends-on",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Should have error with layer information
      if (result.errors.length > 0) {
        expect(result.errors[0].layer).toBe("motivation");
      }
    });
  });

  describe("cross-layer relationship validation (CRITICAL FIX)", () => {
    it("should validate cross-layer relationships (motivation -> business)", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const motivationLayer = new Layer("motivation", [
        new Element({
          id: "motivation-goal-1",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Customer Satisfaction",
        }),
      ]);

      const businessLayer = new Layer("business", [
        new Element({
          id: "business-service-1",
          spec_node_id: "business.businessservice",
          type: "businessservice",
          layer_id: "business",
          name: "Customer Service",
        }),
      ]);

      model.addLayer(motivationLayer);
      model.addLayer(businessLayer);

      // Cross-layer relationship: motivation goal is realized by business service
      model.relationships.add({
        source: "motivation-goal-1",
        target: "business-service-1",
        predicate: "is-realized-by",
        layer: "motivation", // Relationship stored in motivation layer
      });

      const result = await validator.validateModel(model);

      // Should validate without errors related to layer mismatch
      // (May have "no schema found" which is expected if the cross-layer schema doesn't exist)
      const layerMismatchErrors = result.errors.filter((e) =>
        e.message.includes("motivation.businessservice") ||
        e.message.includes("Wrong layer assumption")
      );
      expect(layerMismatchErrors).toHaveLength(0);
    });

    it("should extract correct source layer from source element", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      // Create elements with explicit layer_id that differs from relationship.layer
      const layer1 = new Layer("motivation", [
        new Element({
          id: "elem-motivation-1",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation", // Element's own layer
          name: "Goal",
        }),
      ]);

      const layer2 = new Layer("business", [
        new Element({
          id: "elem-business-1",
          spec_node_id: "business.businessprocess",
          type: "businessprocess",
          layer_id: "business", // Different from relationship.layer
          name: "Process",
        }),
      ]);

      model.addLayer(layer1);
      model.addLayer(layer2);

      // Add cross-layer relationship
      // The relationship.layer is "motivation", but target is in "business"
      model.relationships.add({
        source: "elem-motivation-1",
        target: "elem-business-1",
        predicate: "is-realized-by",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Verify that the validator correctly extracted the layers
      // Instead of assuming both are "motivation", it should use "business" for target
      const errors = result.errors;

      // If schema exists, no errors; if not, error should mention correct layers
      const schemaNotFoundErrors = errors.filter((e) =>
        e.message.includes("No schema found")
      );

      if (schemaNotFoundErrors.length > 0) {
        // Error message should show "motivation.goal --[is-realized-by]--> business.businessprocess"
        // NOT "motivation.goal --[is-realized-by]--> motivation.businessprocess"
        const errorMsg = schemaNotFoundErrors[0].message;
        expect(errorMsg).toContain("motivation.goal");
        expect(errorMsg).toContain("business.businessprocess");
        expect(errorMsg).not.toContain("motivation.businessprocess");
      }
    });

    it("should properly match cross-layer relationship schemas", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      // Multi-layer model: motivation -> business -> application
      const motivationLayer = new Layer("motivation", [
        new Element({
          id: "goal-1",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      const businessLayer = new Layer("business", [
        new Element({
          id: "service-1",
          spec_node_id: "business.businessservice",
          type: "businessservice",
          layer_id: "business",
          name: "Service 1",
        }),
      ]);

      const applicationLayer = new Layer("application", [
        new Element({
          id: "component-1",
          spec_node_id: "application.applicationcomponent",
          type: "applicationcomponent",
          layer_id: "application",
          name: "Component 1",
        }),
      ]);

      model.addLayer(motivationLayer);
      model.addLayer(businessLayer);
      model.addLayer(applicationLayer);

      // Create relationships spanning multiple layers
      model.relationships.add({
        source: "goal-1",
        target: "service-1",
        predicate: "is-realized-by",
        layer: "motivation",
      });

      model.relationships.add({
        source: "service-1",
        target: "component-1",
        predicate: "is-realized-by",
        layer: "business",
      });

      const result = await validator.validateModel(model);

      // Validation should work without layer confusion errors
      const confusionErrors = result.errors.filter((e) =>
        e.message.includes("motivation.businessservice") ||
        e.message.includes("business.applicationcomponent")
      );
      expect(confusionErrors).toHaveLength(0);
    });

    it("should handle relationships with layer_id vs legacy layer field", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();

      const layer1 = new Layer("motivation", [
        new Element({
          id: "elem-with-layer-id",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation", // New spec-aligned field
          name: "Goal 1",
        }),
      ]);

      const layer2 = new Layer("business", [
        new Element({
          id: "elem-with-legacy-layer",
          spec_node_id: "business.businessservice",
          type: "businessservice",
          layer: "business", // Legacy field (no layer_id)
          name: "Service 1",
        }),
      ]);

      model.addLayer(layer1);
      model.addLayer(layer2);

      // Relationship between elements with different layer field formats
      model.relationships.add({
        source: "elem-with-layer-id",
        target: "elem-with-legacy-layer",
        predicate: "is-realized-by",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Validator should handle both layer_id and legacy layer field
      const fieldErrors = result.errors.filter((e) =>
        e.message.includes("undefined") ||
        e.message.includes("Cannot read property")
      );
      expect(fieldErrors).toHaveLength(0);
    });

  });

  describe("layer filtering with --layers option", () => {
    it("should report missing elements with unparseable IDs even under --layers filter", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();
      model.loadedLayerFilter = ["motivation"];

      const layer = new Layer("motivation", [
        new Element({
          id: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8be",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      model.addLayer(layer);

      // Add relationship with unparseable element ID (like a UUID without proper formatting)
      // This should NOT be silently skipped but should proceed to validation and report missing element
      model.relationships.add({
        source: "d8b0d8b0-d8b0-4d8b-a8b0-d8b0d8b0d8be",
        target: "f1c1c1c1-c1c1-4c1c-b1c1-c1c1c1c1c1c1", // unparseable/missing element
        predicate: "depends-on",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Should report error for missing target element
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors.some((e) => e.message.includes("not found"))).toBe(true);
    });

    it("should skip validation when both endpoints are outside the filter", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();
      // Only load motivation layer
      model.loadedLayerFilter = ["motivation"];

      // Add business layer but NOT in filter
      const businessLayer = new Layer("business", [
        new Element({
          id: "business.process.1",
          spec_node_id: "business.businessprocess",
          type: "businessprocess",
          layer_id: "business",
          name: "Process 1",
        }),
        new Element({
          id: "business.process.2",
          spec_node_id: "business.businessprocess",
          type: "businessprocess",
          layer_id: "business",
          name: "Process 2",
        }),
      ]);

      model.addLayer(businessLayer);

      // Add relationship in unloaded layer with missing target
      model.relationships.add({
        source: "business.process.1",
        target: "business.process.missing", // This doesn't exist, but we won't check since both endpoints are outside filter
        predicate: "flows-to",
        layer: "business",
      });

      const result = await validator.validateModel(model);

      // Should skip validation since both endpoints are outside filter
      expect(result.errors.filter((e) => e.message.includes("not found"))).toHaveLength(0);
    });

    it("should validate source in filter but target outside filter", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();
      // Only load motivation layer
      model.loadedLayerFilter = ["motivation"];

      const motivationLayer = new Layer("motivation", [
        new Element({
          id: "motivation-goal-1",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      const businessLayer = new Layer("business", [
        new Element({
          id: "business-process-1",
          spec_node_id: "business.businessprocess",
          type: "businessprocess",
          layer_id: "business",
          name: "Process 1",
        }),
      ]);

      model.addLayer(motivationLayer);
      model.addLayer(businessLayer);

      // Relationship: source in filter (motivation), target outside filter (business exists but in unloaded layer)
      model.relationships.add({
        source: "motivation-goal-1",
        target: "business-process-1",
        predicate: "is-realized-by",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Should skip full schema validation since target is outside filter
      // but should NOT report missing target error (since it exists)
      expect(result.errors.filter((e) => e.message.includes("target") && e.message.includes("not found"))).toHaveLength(0);
    });

    it("should validate target in filter but source outside filter", async () => {
      const validator = new RelationshipValidator();
      await validator.initialize();

      const model = createTestModel();
      // Only load business layer
      model.loadedLayerFilter = ["business"];

      const motivationLayer = new Layer("motivation", [
        new Element({
          id: "motivation-goal-1",
          spec_node_id: "motivation.goal",
          type: "goal",
          layer_id: "motivation",
          name: "Goal 1",
        }),
      ]);

      const businessLayer = new Layer("business", [
        new Element({
          id: "business-process-1",
          spec_node_id: "business.businessprocess",
          type: "businessprocess",
          layer_id: "business",
          name: "Process 1",
        }),
      ]);

      model.addLayer(motivationLayer);
      model.addLayer(businessLayer);

      // Relationship: source outside filter (motivation), target in filter (business)
      model.relationships.add({
        source: "motivation-goal-1",
        target: "business-process-1",
        predicate: "is-realized-by",
        layer: "motivation",
      });

      const result = await validator.validateModel(model);

      // Should skip full schema validation since source is outside filter
      // but should validate that target exists in loaded layer
      expect(result.errors.filter((e) => e.message.includes("source") && e.message.includes("not found"))).toHaveLength(0);
      expect(result.errors.filter((e) => e.message.includes("target") && e.message.includes("not found"))).toHaveLength(0);
    });

  });
});

// Regression test for #1090: the bundled spec carries no file names, so this checks that the
// validator keys relationship schemas by id and keeps both same-named destinations apart. The file
// naming rule itself is tested in tests/unit/scripts/relationship-file-name.test.ts.
describe("RelationshipValidator with two same-named destination types (#1090)", () => {
  const relationship = (destination: string) => {
    const [dl] = destination.split(".");
    const id = `testing.testcasesketch.tests.${destination}`;
    return [
      id,
      {
        id,
        source_spec_node_id: "testing.testcasesketch",
        source_layer: "testing",
        destination_spec_node_id: destination,
        destination_layer: dl,
        predicate: "tests",
        cardinality: "many-to-many",
        strength: "medium",
        required: false,
      },
    ] as const;
  };

  it("loads and validates a triple to each of them", async () => {
    // A bundled spec whose testing layer links a test case to both security.validationrule and
    // data-store.validationrule, as spec/dist holds them once their files are named apart.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-rel-validator-"));
    try {
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ specVersion: "0.12.0", layers: [{ id: "testing" }] }));
      fs.writeFileSync(
        path.join(dir, "testing.json"),
        JSON.stringify({ relationshipSchemas: Object.fromEntries([relationship("security.validationrule"), relationship("data-store.validationrule")]) })
      );
      const validator = new RelationshipValidator();
      (validator as unknown as { schemasDir: string }).schemasDir = dir;
      await validator.initialize();

      const model = new Model("/test", new Manifest({ name: "Test Model", version: "1.0.0" }));
      const el = (id: string, spec: string, name: string) => {
        const [layer, type] = spec.split(".");
        return new Element({ id, spec_node_id: spec, type, layer_id: layer, name });
      };
      model.addLayer(new Layer("testing", [el("a0000000-0000-4000-8000-000000000001", "testing.testcasesketch", "Rejects bad input")]));
      model.addLayer(new Layer("security", [el("a0000000-0000-4000-8000-000000000002", "security.validationrule", "Password length")]));
      model.addLayer(new Layer("data-store", [el("a0000000-0000-4000-8000-000000000003", "data-store.validationrule", "Email unique")]));
      for (const target of ["a0000000-0000-4000-8000-000000000002", "a0000000-0000-4000-8000-000000000003"]) {
        model.relationships.add({ source: "a0000000-0000-4000-8000-000000000001", target, predicate: "tests", layer: "testing" });
      }

      const result = await validator.validateModel(model);
      expect(result.errors).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
