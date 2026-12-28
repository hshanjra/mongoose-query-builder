import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { QueryBuilder } from "../src";
import { UserDocument } from "./test-utils/models";

const userSchema = new mongoose.Schema<UserDocument>({
  name: String,
  age: Number,
  email: String,
  isActive: Boolean,
  user_id: String,
  created_at: Date,
});

describe("QueryBuilder", () => {
  let mongoServer: MongoMemoryServer;
  let User: mongoose.Model<UserDocument>;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);

    // Define the model
    User = mongoose.model<UserDocument>("User", userSchema);
  }, 30000); // Increase timeout to 30 seconds

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  beforeEach(async () => {
    await User.deleteMany({});
  });

  describe("query operations", () => {
    beforeEach(async () => {
      await User.create([
        { name: "John", age: 25, email: "john@test.com", isActive: true },
        { name: "Jane", age: 30, email: "jane@test.com", isActive: true },
        { name: "Bob", age: 20, email: "bob@test.com", isActive: false },
      ]);
    });

    it("should find all documents", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
      });
      expect(data).toHaveLength(3);
    });

    it("should find with conditions using filters", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        filters: {
          age_gt: 20,
        },
      });
      expect(data).toHaveLength(2);
      expect(data.every((user) => user.age > 20)).toBe(true);
    });

    it("should support field selection", async () => {
      console.log("Running field selection test");
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        fields: ["name", "email"],
      });
      console.log("Query response:", {
        data: data.map((doc) => ({
          name: doc.name,
          email: doc.email,
          hasAge: doc.hasOwnProperty("age"),
          hasIsActive: doc.hasOwnProperty("isActive"),
        })),
      });
      expect(data[0]).toHaveProperty("name");
      expect(data[0]).toHaveProperty("email");
      expect(Object.prototype.hasOwnProperty.call(data[0], "age")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(data[0], "isActive")).toBe(
        false
      );
    });

    it("should support sorting", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        sort: "age:desc",
      });
      expect(data[0].age).toBe(30);
      expect(data[1].age).toBe(25);
      expect(data[2].age).toBe(20);
    });

    it("should support multiple sorting criteria", async () => {
      console.log("Running multiple sorting criteria test");
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        sort: [
          { field: "isActive", order: "desc" },
          { field: "age", order: "asc" },
        ],
      });
      console.log("Query response:", {
        data: data.map((doc) => ({
          name: doc.name,
          isActive: doc.isActive,
          age: doc.age,
        })),
      });
      expect(data[0].isActive).toBe(true);
      expect(data[1].isActive).toBe(true);
      expect(data[2].isActive).toBe(false);
      // Check age sorting within isActive groups
      expect(data[0].age).toBeLessThan(data[1].age);
    });

    it("should support pagination", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        pagination: {
          page: 1,
          limit: 2,
        },
        sort: "age:asc",
      });
      expect(data).toHaveLength(2);
      expect(metadata.totalCount).toBe(3);
      expect(metadata.currentPage).toBe(1);
      expect(metadata.pageSize).toBe(2);
      expect(metadata.hasNextPage).toBe(true);
      expect(metadata.hasPrevPage).toBe(false);
    });

    it("should apply default filters", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        defaultFilters: { isActive: true },
      });
      expect(data).toHaveLength(2);
      expect(data.every((user) => user.isActive)).toBe(true);
    });

    it("should combine default filters with user filters", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        defaultFilters: { isActive: true },
        filters: { age_gt: 25 },
      });
      expect(data).toHaveLength(1);
      expect(data[0].name).toBe("Jane");
      expect(data[0].isActive).toBe(true);
      expect(data[0].age).toBeGreaterThan(25);
    });
  });

  describe("aggregation operations", () => {
    beforeEach(async () => {
      await User.create([
        { name: "John", age: 25, email: "john@test.com", isActive: true },
        { name: "Jane", age: 30, email: "jane@test.com", isActive: true },
        { name: "Bob", age: 20, email: "bob@test.com", isActive: false },
      ]);
    });

    it("should include metadata with query results", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        filters: {},
        pagination: {
          page: 1,
          limit: 10,
        },
      });

      expect(metadata.totalCount).toBe(3);
      expect(metadata.currentPage).toBe(1);
      expect(metadata.hasNextPage).toBe(false);
      expect(metadata.executionTimeMs).toBeDefined();
    });
  });

  describe("bug fixes and performance options", () => {
    beforeEach(async () => {
      await User.create([
        {
          name: "John",
          age: 25,
          email: "john@test.com",
          isActive: true,
          user_id: "u_1",
          created_at: new Date("2024-01-01"),
        },
        {
          name: "Jane",
          age: 30,
          email: "jane@test.com",
          isActive: true,
          user_id: "u_2",
          created_at: new Date("2024-02-01"),
        },
        {
          name: "Bob",
          age: 20,
          email: "bob@test.com",
          isActive: false,
          user_id: "u_3",
          created_at: new Date("2024-03-01"),
        },
      ]);
    });

    it("should support underscore field names with and without operators", async () => {
      const queryBuilder = new QueryBuilder();

      const eqRes = await queryBuilder.graph<UserDocument>({
        entity: "User",
        filters: { user_id: "u_2" },
      });
      expect(eqRes.data).toHaveLength(1);
      expect(eqRes.data[0].name).toBe("Jane");

      const rangeRes = await queryBuilder.graph<UserDocument>({
        entity: "User",
        filters: { created_at_gte: new Date("2024-02-01") },
      });
      expect(rangeRes.data).toHaveLength(2);
    });

    it("should enforce restrictedFields across filters, fields, and sort", async () => {
      const queryBuilder = new QueryBuilder();
      const { data, metadata } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        fields: ["name", "email"],
        filters: { email: "john@test.com", isActive: true },
        sort: "email:asc",
        restrictedFields: ["email"],
      });

      expect(data).toHaveLength(2);
      expect(metadata.query?.fields).toEqual(["name"]);
      expect(metadata.query?.filters).toEqual({ isActive: true });
      expect(metadata.query?.sort).toEqual({});
      expect(data[0].email).toBeUndefined();
    });

    it("should support exclusion projections and -_id", async () => {
      const queryBuilder = new QueryBuilder();

      const exclRes = await queryBuilder.graph<UserDocument>({
        entity: "User",
        fields: ["-email"],
        lean: true,
      });
      expect(exclRes.data[0]).toHaveProperty("name");
      expect(exclRes.data[0]).not.toHaveProperty("email");

      const noIdRes = await queryBuilder.graph<UserDocument>({
        entity: "User",
        fields: ["name", "-_id"],
        lean: true,
      });
      expect(noIdRes.data[0]).toHaveProperty("name");
      expect(noIdRes.data[0]).not.toHaveProperty("_id");
    });

    it("should return plain objects when lean is true", async () => {
      const queryBuilder = new QueryBuilder();
      const { data } = await queryBuilder.graph<UserDocument>({
        entity: "User",
        lean: true,
      });
      expect(data).toHaveLength(3);
      expect(typeof (data[0] as any).save).toBe("undefined");
      expect(Object.prototype.hasOwnProperty.call(data[0], "name")).toBe(true);
    });

    it("should support offset pagination and clamp negative page/limit", async () => {
      const queryBuilder = new QueryBuilder();
      const res = await queryBuilder.graph<UserDocument>({
        entity: "User",
        sort: "age:asc",
        pagination: { page: -2, limit: 1, offset: 1 },
      });
      expect(res.data).toHaveLength(1);
      expect(res.data[0].age).toBe(25);
      expect(res.metadata.currentPage).toBe(1);
      expect(res.metadata.totalCount).toBe(3);
    });
  });
});
