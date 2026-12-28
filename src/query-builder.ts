import mongoose, {
  Document,
  Model,
  Query,
  FilterQuery,
  Connection,
} from "mongoose";
import { QueryOptions, GraphQueryConfig, GraphQueryResponse } from "./types";
import {
  buildFullTextSearchQuery,
  includeTextScore,
  sortByTextScore,
} from "./operators";

export class QueryBuilder {
  private connection: Connection | null = null;

  constructor(connection?: Connection) {
    this.connection = connection || null;
  }

  /**
   * Execute a query using the provided configuration
   * @param config Configuration object with entity name and query options
   * @returns Promise resolving to the query results with data and metadata
   */
  public async graph<T extends Document>(
    config: GraphQueryConfig<T>
  ): Promise<GraphQueryResponse<T>> {
    const { entity, ...queryConfig } = config;

    // Get the model from the connection or use the provided model directly
    let model: Model<T>;

    if (typeof entity === "string") {
      try {
        // Try to get the model from the provided connection first
        if (this.connection) {
          model = this.connection.model<T>(entity);
        } else {
          // Fall back to global mongoose
          model = mongoose.model<T>(entity);
        }
      } catch (error) {
        throw new Error(
          `Model "${entity}" not found. Make sure the model is registered with mongoose before using it with QueryBuilder.`
        );
      }
    } else if (entity && typeof entity === "object" && "find" in entity) {
      // User directly passed a model instance
      model = entity as Model<T>;
    } else {
      throw new Error(
        "Invalid entity provided. Please provide either a model name string or a Mongoose Model instance."
      );
    }

    // Start timing execution
    const startTime = Date.now();

    // Build the normalized options
    const options = this.normalizeOptions(queryConfig);

    // Build combined filter query once for both data and count queries
    const filterQuery = this.buildCombinedFilterQuery<T>(options);

    // Build and execute the query (and count in parallel if paginated)
    const query = this.buildQuery(model, options, filterQuery);

    let data: T[];
    let totalCount = 0;

    if (options.pagination) {
      const countPromise =
        Object.keys(filterQuery).length === 0 && !options.fullTextSearch
          ? model.estimatedDocumentCount()
          : this.buildCountQuery(model, options, filterQuery).countDocuments();

      [data, totalCount] = await Promise.all([
        query.exec() as unknown as Promise<T[]>,
        countPromise,
      ]);
    } else {
      data = (await query.exec()) as unknown as T[];
      totalCount = data.length;
    }

    // Calculate pagination metadata
    const page = Math.max(1, options.pagination?.page || 1);
    const limit = Math.max(1, options.pagination?.limit || 10);
    const totalPages = Math.ceil(totalCount / limit);

    // Calculate execution time
    const executionTimeMs = Date.now() - startTime;

    // Return the standardized response
    return {
      data,
      metadata: {
        totalCount,
        currentPage: page,
        pageSize: limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
        executionTimeMs,
        query: {
          filters: options.filters,
          sort: this.transformSortingToRecord(options.sorting),
          pagination: options.pagination
            ? {
                page: options.pagination.page,
                limit: options.pagination.limit,
              }
            : undefined,
          fields: options.selectFields,
          fullTextSearch: options.fullTextSearch,
        },
      },
    };
  }

  // Private helper methods

  private normalizeOptions(options: Partial<GraphQueryConfig>): QueryOptions {
    const normalized: QueryOptions = {};

    // Normalize filters
    if (options.filters) {
      normalized.filters = this.parseFilters(options.filters);
    }

    // Normalize sorting
    if (options.sort) {
      normalized.sorting = this.parseSorting(options.sort);
    }

    // Normalize pagination
    if (options.pagination) {
      normalized.pagination = {
        page: Math.max(1, options.pagination.page || 1),
        limit: Math.max(1, options.pagination.limit || 10),
        offset:
          options.pagination.offset !== undefined
            ? Math.max(0, options.pagination.offset)
            : undefined,
        cursor: options.pagination.cursor,
      };
    }

    // Normalize field selection
    if (options.fields) {
      normalized.selectFields = this.parseSelect(options.fields);
    }

    // Normalize expansion/population
    if (options.expand) {
      normalized.populate = this.parseExpand(options.expand);
    }

    // Copy other options
    normalized.defaultFilters = options.defaultFilters;
    normalized.restrictedFields = options.restrictedFields;
    normalized.fullTextSearch = options.fullTextSearch;
    normalized.lean = options.lean;

    // Enforce restrictedFields across filters, selectFields, sorting, and populate
    if (normalized.restrictedFields && normalized.restrictedFields.length > 0) {
      this.stripRestrictedFields(normalized, normalized.restrictedFields);
    }

    return normalized;
  }

  private stripRestrictedFields(
    options: QueryOptions,
    restrictedFields: string[]
  ): void {
    const restrictedSet = new Set(restrictedFields);

    if (options.filters) {
      const sanitizedFilters: Record<string, any> = {};
      for (const [key, value] of Object.entries(options.filters)) {
        const { field } = this.splitFilterKey(key);
        if (!this.isRestrictedField(field, restrictedSet)) {
          sanitizedFilters[key] = value;
        }
      }
      options.filters = sanitizedFilters;
    }

    if (options.selectFields) {
      options.selectFields = options.selectFields.filter((field) => {
        const cleanField = field.replace(/^[-+]/, "");
        return !this.isRestrictedField(cleanField, restrictedSet);
      });
    }

    if (options.sorting) {
      options.sorting = options.sorting.filter(
        (item) => !this.isRestrictedField(item.field, restrictedSet)
      );
    }

    if (options.populate) {
      options.populate = options.populate
        .filter((item) => !this.isRestrictedField(item.path, restrictedSet))
        .map((item) => {
          if (!item.select) return item;
          return {
            ...item,
            select: item.select.filter((field) => {
              const cleanField = field.replace(/^[-+]/, "");
              return (
                !this.isRestrictedField(cleanField, restrictedSet) &&
                !this.isRestrictedField(
                  `${item.path}.${cleanField}`,
                  restrictedSet
                )
              );
            }),
          };
        });
    }
  }

  private isRestrictedField(
    fieldPath: string,
    restrictedSet: Set<string>
  ): boolean {
    if (restrictedSet.has(fieldPath)) return true;
    for (const restricted of restrictedSet) {
      if (
        fieldPath.startsWith(`${restricted}.`) ||
        fieldPath.endsWith(`.${restricted}`)
      ) {
        return true;
      }
    }
    return false;
  }

  private splitFilterKey(key: string): {
    field: string;
    operator: string | null;
  } {
    const lastUnderscore = key.lastIndexOf("_");
    if (lastUnderscore > 0) {
      const field = key.slice(0, lastUnderscore);
      const operator = key.slice(lastUnderscore + 1);
      if (
        operator === "between" ||
        this.mapOperatorToMongoOperator(operator) !== null
      ) {
        return { field, operator };
      }
    }
    return { field: key, operator: null };
  }

  private parseFilters(filters: Record<string, any>): Record<string, any> {
    const parsed: Record<string, any> = {};

    for (const [key, value] of Object.entries(filters)) {
      const { field, operator } = this.splitFilterKey(key);

      if (operator) {
        switch (operator) {
          case "in":
          case "nin":
          case "all":
            parsed[key] = typeof value === "string" ? value.split(",") : value;
            break;
          case "exists":
            parsed[key] = String(value).toLowerCase() === "true";
            break;
          case "gt":
          case "gte":
          case "lt":
          case "lte":
            parsed[key] =
              typeof value === "string" &&
              value.trim() !== "" &&
              !isNaN(Number(value))
                ? Number(value)
                : value;
            break;
          case "between":
            if (typeof value === "string") {
              const parts = value.split(",").map((v) => v.trim());
              if (parts.length === 2 && parts[0] !== "" && parts[1] !== "") {
                const min = Number(parts[0]);
                const max = Number(parts[1]);
                if (!isNaN(min) && !isNaN(max)) {
                  parsed[`${field}_gte`] = min;
                  parsed[`${field}_lte`] = max;
                }
              }
            }
            break;
          case "regex":
            parsed[key] = value;
            break;
          default:
            parsed[key] = value;
        }
      } else {
        parsed[key] = value;
      }
    }

    return parsed;
  }

  private parseSorting(
    sort: QueryOptions["sort"]
  ): Array<{ field: string; order: "asc" | "desc" }> {
    if (typeof sort === "string") {
      return sort.split(",").map((item) => {
        const [field, order = "asc"] = item.split(":");
        return { field, order: order.toLowerCase() as "asc" | "desc" };
      });
    }

    if (Array.isArray(sort)) {
      if (sort.length === 0) {
        return [];
      }

      if (typeof sort[0] === "string") {
        return (sort as string[]).map((item) => {
          const [field, order = "asc"] = item.split(":");
          return { field, order: order.toLowerCase() as "asc" | "desc" };
        });
      }

      return (sort as Array<{ field: string; order: "asc" | "desc" }>).map(
        (item) => ({
          field: item.field,
          order: (item.order || "asc").toLowerCase() as "asc" | "desc",
        })
      );
    }

    return [];
  }

  private parseSelect(select: QueryOptions["select"]): string[] {
    if (typeof select === "string") {
      return select.split(",").map((field) => field.trim());
    }

    if (Array.isArray(select)) {
      return select;
    }

    if (typeof select === "object" && select !== null) {
      return Object.entries(select)
        .filter(([_, value]) => value === 1 || value === 0)
        .map(([field, value]) => (value === 0 ? `-${field}` : field));
    }

    return [];
  }

  private parseExpand(
    expand: QueryOptions["expand"]
  ): { path: string; select?: string[] }[] {
    if (typeof expand === "string") {
      return expand.split(",").map((path) => ({ path: path.trim() }));
    }

    if (Array.isArray(expand)) {
      if (expand.length === 0) {
        return [];
      }

      if (typeof expand[0] === "string") {
        return (expand as string[]).map((path) => ({ path }));
      }
      return (expand as Array<{ path: string; select?: string[] }>).map(
        (item) => ({
          path: item.path,
          select: item.select,
        })
      );
    }

    return [];
  }

  private buildQuery<T extends Document>(
    model: Model<T>,
    options: QueryOptions,
    filterQuery: FilterQuery<T>
  ): Query<T[], T> {
    let query = model.find() as Query<T[], T>;

    // Apply precomputed filters
    if (Object.keys(filterQuery).length > 0) {
      query = query.find(filterQuery);
    }

    // Apply full-text search filter & score projection if specified
    if (options.fullTextSearch) {
      query = this.applyFullTextSearch(query, options.fullTextSearch, false);
    }

    // Apply sorting (preserving textScore metadata when sortByScore is enabled)
    if (options.sorting && options.sorting.length > 0) {
      const sortOptions: Record<string, any> = {};
      if (
        options.fullTextSearch?.sortByScore &&
        !options.sorting.some((s) => s.field === "score")
      ) {
        sortOptions.score = { $meta: "textScore" };
      }
      for (const { field, order } of options.sorting) {
        if (field === "score" && options.fullTextSearch?.sortByScore) {
          sortOptions.score = { $meta: "textScore" };
        } else {
          sortOptions[field] = order === "asc" ? 1 : -1;
        }
      }
      query = query.sort(sortOptions);
    } else if (options.fullTextSearch?.sortByScore) {
      query = query.sort(sortByTextScore());
    }

    // Apply field selection (supports inclusion, -_id, and exclusion-only projections)
    if (options.selectFields && options.selectFields.length > 0) {
      const hasInclusion = options.selectFields.some(
        (field) => !field.startsWith("-")
      );
      const projection: Record<string, 1 | 0> = {};

      if (hasInclusion) {
        for (const field of options.selectFields) {
          if (field === "-_id") {
            projection._id = 0;
          } else if (!field.startsWith("-")) {
            projection[field] = 1;
          }
        }
      } else {
        for (const field of options.selectFields) {
          projection[field.slice(1)] = 0;
        }
      }

      if (Object.keys(projection).length > 0) {
        query = query.select(projection);
      }
    }

    // Apply population/expansion
    const populateOpts = options.populate;
    if (populateOpts && populateOpts.length > 0) {
      populateOpts.forEach((opt) => {
        if (opt.select && opt.select.length > 0) {
          const hasInclusion = opt.select.some((f) => !f.startsWith("-"));
          const projection: Record<string, 1 | 0> = {};

          if (hasInclusion) {
            opt.select.forEach((field) => {
              if (!field.startsWith("-")) {
                projection[field] = 1;
              }
            });
            if (opt.select.includes("-_id")) {
              projection._id = 0;
            } else {
              projection._id = 1;
            }
          } else {
            opt.select.forEach((field) => {
              projection[field.slice(1)] = 0;
            });
          }

          query = query.populate({
            path: opt.path,
            select: projection,
          }) as Query<T[], T>;
        } else {
          query = query.populate(opt.path) as Query<T[], T>;
        }
      });
    }

    // Apply pagination last
    if (options.pagination) {
      const page = Math.max(1, options.pagination.page || 1);
      const limit = Math.max(1, options.pagination.limit || 10);
      const skip =
        options.pagination.offset !== undefined
          ? Math.max(0, options.pagination.offset)
          : (page - 1) * limit;
      query = query.skip(skip).limit(limit);
    }

    // Return plain JS objects when lean is enabled
    if (options.lean) {
      query = query.lean() as unknown as Query<T[], T>;
    }

    return query;
  }

  private buildCountQuery<T extends Document>(
    model: Model<T>,
    options: QueryOptions,
    filterQuery: FilterQuery<T>
  ): Query<number, T> {
    let query = model.find() as Query<T[], T>;

    if (Object.keys(filterQuery).length > 0) {
      query = query.find(filterQuery);
    }

    // Apply full-text search filter only (no projection or sort needed for count)
    if (options.fullTextSearch) {
      query = this.applyFullTextSearch(query, options.fullTextSearch, false, false);
    }

    return query as unknown as Query<number, T>;
  }

  private buildCombinedFilterQuery<T extends Document>(
    options: QueryOptions
  ): FilterQuery<T> {
    let filterQuery: FilterQuery<T> = {};

    if (options.defaultFilters) {
      filterQuery = { ...this.buildFilterQuery(options.defaultFilters) };
    }

    if (options.filters) {
      const userFilterQuery = this.buildFilterQuery(options.filters);
      filterQuery = this.mergeFilterQueries(filterQuery, userFilterQuery);
    }

    return filterQuery;
  }

  private applyFullTextSearch<T extends Document>(
    query: Query<T[], T>,
    fullTextSearch: NonNullable<QueryOptions["fullTextSearch"]>,
    applySort: boolean = true,
    applyScoreProjection: boolean = true
  ): Query<T[], T> {
    const {
      searchText,
      language,
      caseSensitive = false,
      diacriticSensitive = false,
      sortByScore = false,
    } = fullTextSearch;

    const textSearchQuery = buildFullTextSearchQuery({
      searchText,
      language,
      caseSensitive,
      diacriticSensitive,
    });

    // Apply the text search query
    query = query.find(textSearchQuery);

    // Include text score in projection if sortByScore is true
    if (sortByScore && applyScoreProjection) {
      query = query.select(includeTextScore());
    }
    if (sortByScore && applySort) {
      query = query.sort(sortByTextScore());
    }

    return query;
  }

  // Helper methods for query building
  private mergeFilterQueries<T>(
    defaultFilters: FilterQuery<T>,
    userFilters: FilterQuery<T>
  ): FilterQuery<T> {
    const mergedQuery: FilterQuery<T> = { ...defaultFilters };

    // For each user filter
    for (const [field, condition] of Object.entries(userFilters)) {
      // If this field already has a condition from default filters
      if (field in mergedQuery) {
        if (
          (field === "$and" || field === "$or") &&
          Array.isArray(mergedQuery[field]) &&
          Array.isArray(condition)
        ) {
          (mergedQuery as Record<string, any>)[field] = [
            ...(mergedQuery[field] as any[]),
            ...condition,
          ];
        } else if (
          typeof mergedQuery[field] !== "object" ||
          mergedQuery[field] === null ||
          typeof condition !== "object" ||
          condition === null ||
          mergedQuery[field] instanceof Date ||
          condition instanceof Date
        ) {
          // Use $and to combine the conditions
          if (!mergedQuery.$and) {
            mergedQuery.$and = [];
          }

          // Create individual field conditions
          const defaultCondition: Record<string, any> = {};
          defaultCondition[field] = mergedQuery[field];

          const userCondition: Record<string, any> = {};
          userCondition[field] = condition;

          // Add both conditions to $and array
          mergedQuery.$and.push(defaultCondition, userCondition);

          // Remove the original field to avoid duplication
          delete mergedQuery[field as keyof typeof mergedQuery];
        } else {
          // Both conditions are objects with operators, merge them
          (mergedQuery as Record<string, any>)[field] = {
            ...(mergedQuery[field] as object),
            ...(condition as object),
          };
        }
      } else {
        // Field doesn't exist in default filters, simply add it
        (mergedQuery as Record<string, any>)[field] = condition;
      }
    }

    return mergedQuery;
  }

  private buildFilterQuery(filters: Record<string, any>): FilterQuery<any> {
    const query: FilterQuery<any> = {};

    for (const [key, value] of Object.entries(filters)) {
      const { field: fieldName, operator } = this.splitFilterKey(key);

      if (operator) {
        // Map the operator to MongoDB operator
        const mongoOperator = this.mapOperatorToMongoOperator(operator);

        if (mongoOperator) {
          // Special case for direct equality operator
          if (mongoOperator === "$eq") {
            query[fieldName] = value;
          } else {
            // Initialize field object if it doesn't exist
            query[fieldName] = (query[fieldName] ||
              {}) as FilterQuery<any>[string];
            const fieldQuery = query[fieldName] as Record<string, any>;

            // Handle arrays for operators like $in, $nin, $all
            if (
              ["$in", "$nin", "$all"].includes(mongoOperator) &&
              !Array.isArray(value)
            ) {
              fieldQuery[mongoOperator] =
                typeof value === "string" ? value.split(",") : [value];
            } else {
              fieldQuery[mongoOperator] = value;
            }
          }
        }
      } else {
        // Regular field without operator, treat as equality
        query[key] = value;
      }
    }

    return query;
  }

  private mapOperatorToMongoOperator(operator: string): string | null {
    const operatorMap: Record<string, string> = {
      eq: "$eq",
      ne: "$ne",
      gt: "$gt",
      gte: "$gte",
      lt: "$lt",
      lte: "$lte",
      in: "$in",
      nin: "$nin",
      regex: "$regex",
      exists: "$exists",
      type: "$type",
      mod: "$mod",
      all: "$all",
      size: "$size",
      elemMatch: "$elemMatch",
      text: "$text",
    };

    return operatorMap[operator] || null;
  }

  private transformSortingToRecord(
    sorting?: { field: string; order: "asc" | "desc" }[]
  ): Record<string, string> | undefined {
    if (!sorting) return undefined;

    const sortRecord: Record<string, string> = {};
    for (const { field, order } of sorting) {
      sortRecord[field] = order;
    }
    return sortRecord;
  }
}
