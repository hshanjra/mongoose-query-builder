import { Request, Response, NextFunction } from "express";
import { QueryOptions } from "../types";

// Extend the Express Request interface
declare global {
  namespace Express {
    interface Request {
      queryOptions: {
        fields?: string[];
        filters?: Record<string, any>;
        pagination?: {
          page?: number;
          limit?: number;
          offset?: number;
          cursor?: string;
        };
        sort?: string | Array<{ field: string; order: "asc" | "desc" }>;
        expand?: Array<{ path: string; select?: string[] }>;
        fullTextSearch?: {
          searchText: string;
          language?: string;
          sortByScore?: boolean;
        };
        defaultFilters?: Record<string, any>;
        restrictedFields?: string[];
      };
    }
  }
}

export interface QueryBuilderMiddlewareOptions {
  maxLimit?: number;
  defaultLimit?: number;
  allowedFields?: string[];
  restrictedFields?: string[];
  defaultFilters?: Record<string, any>;
  routeConfig?: Record<
    string,
    {
      maxLimit?: number;
      defaultLimit?: number;
      allowedFields?: string[];
      restrictedFields?: string[];
      defaultFilters?: Record<string, any>;
    }
  >;
}

const getStringParam = (val: unknown): string | undefined => {
  if (typeof val === "string") return val;
  if (Array.isArray(val) && typeof val[0] === "string") return val[0];
  return undefined;
};

export const QueryBuilderMiddleware = (
  options: QueryBuilderMiddlewareOptions = {}
) => {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      // Get route-specific config if exists
      const routeConfig = options.routeConfig?.[req.path] || {};

      const queryOptions: Request["queryOptions"] = {};
      const maxLimit = routeConfig.maxLimit ?? options.maxLimit ?? 100;
      const defaultLimit =
        routeConfig.defaultLimit ?? options.defaultLimit ?? 10;
      const allowedFields =
        routeConfig.allowedFields ?? options.allowedFields;
      const restrictedFields =
        routeConfig.restrictedFields ?? options.restrictedFields ?? [];
      const defaultFilters =
        options.defaultFilters || routeConfig.defaultFilters
          ? {
              ...options.defaultFilters,
              ...routeConfig.defaultFilters,
            }
          : undefined;

      // Parse filters from query params
      const reservedParams = new Set([
        "select",
        "expand",
        "sort",
        "page",
        "limit",
        "offset",
        "cursor",
        "search",
        "fields",
        "searchLanguage",
        "searchScore",
      ]);

      // Handle filters
      queryOptions.filters = {};
      Object.entries(req.query).forEach(([key, value]) => {
        if (!reservedParams.has(key) && value !== undefined) {
          // Handle array values (e.g., tags_in=tag1,tag2)
          if (
            typeof value === "string" &&
            (key.endsWith("_in") ||
              key.endsWith("_nin") ||
              key.endsWith("_all"))
          ) {
            queryOptions.filters![key] = value.split(",");
          } else if (typeof value === "string" && value.trim() !== "") {
            // Convert numeric strings to numbers
            const numValue = Number(value);
            queryOptions.filters![key] = !isNaN(numValue) ? numValue : value;
          } else {
            queryOptions.filters![key] = value;
          }
        }
      });

      // Apply default filters if provided
      if (defaultFilters && Object.keys(defaultFilters).length > 0) {
        queryOptions.defaultFilters = defaultFilters;
      }

      // Handle field selection
      const selectFields = getStringParam(req.query.select ?? req.query.fields);
      if (selectFields) {
        const fields = selectFields.split(",").map((field) => field.trim());

        if (allowedFields) {
          queryOptions.fields = fields.filter((field) =>
            allowedFields.includes(field.replace(/^-/, ""))
          );
        } else {
          queryOptions.fields = fields;
        }
      }

      // Handle expansion/population
      const expandStr = getStringParam(req.query.expand);
      if (expandStr) {
        const expands: Array<{ path: string; select?: string[] }> = [];
        let currentPath = "";
        let buffer = "";
        let inParentheses = false;

        // Parse character by character to handle nested parentheses
        for (let i = 0; i < expandStr.length; i++) {
          const char = expandStr[i];
          if (char === "(" && !inParentheses) {
            inParentheses = true;
            currentPath = buffer.trim();
            buffer = "";
          } else if (char === ")" && inParentheses) {
            inParentheses = false;
            expands.push({
              path: currentPath,
              select: buffer.split(",").map((s) => s.trim()),
            });
            buffer = "";
          } else if (char === "," && !inParentheses) {
            if (buffer.trim()) {
              expands.push({ path: buffer.trim() });
            }
            buffer = "";
          } else {
            buffer += char;
          }
        }

        // Handle last item (including unclosed parenthesis)
        if (inParentheses && currentPath) {
          const select = buffer
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          expands.push({
            path: currentPath,
            ...(select.length > 0 ? { select } : {}),
          });
        } else if (buffer.trim()) {
          expands.push({ path: buffer.trim() });
        }

        queryOptions.expand = expands;
      }

      // Handle sorting
      const sortParam = getStringParam(req.query.sort);
      if (sortParam) {
        const validOrders = new Set(["asc", "desc"]);

        try {
          if (sortParam.includes(",")) {
            // Handle multiple sort criteria
            const sortFields = sortParam
              .split(",")
              .map((sort) => {
                const [field, order = "asc"] = sort.split(":");
                return validOrders.has(order.toLowerCase())
                  ? {
                      field: field.trim(),
                      order: order.toLowerCase() as "asc" | "desc",
                    }
                  : null;
              })
              .filter(Boolean);

            if (sortFields.length > 0) {
              queryOptions.sort = sortFields.filter(
                (field): field is { field: string; order: "asc" | "desc" } =>
                  field !== null
              );
            }
          } else {
            // Handle single sort criterion
            const [field, order = "asc"] = sortParam.split(":");
            if (validOrders.has(order.toLowerCase())) {
              queryOptions.sort = [
                {
                  field: field.trim(),
                  order: order.toLowerCase() as "asc" | "desc",
                },
              ];
            }
          }
        } catch (error) {
          // Invalid sort parameter - ignore it
        }
      }

      // Handle pagination
      const parsedPage = parseInt(getStringParam(req.query.page) || "", 10);
      const page = Math.max(1, isNaN(parsedPage) ? 1 : parsedPage);
      const parsedLimit = parseInt(getStringParam(req.query.limit) || "", 10);
      const limit = Math.max(
        1,
        Math.min(isNaN(parsedLimit) ? defaultLimit : parsedLimit, maxLimit)
      );

      queryOptions.pagination = {
        page,
        limit,
      };

      // Handle cursor-based pagination
      const cursorParam = getStringParam(req.query.cursor);
      if (cursorParam) {
        queryOptions.pagination.cursor = cursorParam;
      }

      // Handle full-text search
      const searchParam = getStringParam(req.query.search);
      if (searchParam) {
        const searchLanguage = getStringParam(req.query.searchLanguage);
        const searchScore = getStringParam(req.query.searchScore);
        queryOptions.fullTextSearch = {
          searchText: searchParam,
          ...(searchLanguage && {
            language: searchLanguage,
          }),
          sortByScore: searchScore === "true",
        };
      }

      // Add restricted fields
      if (restrictedFields.length > 0) {
        queryOptions.restrictedFields = restrictedFields;
      }

      // Attach normalized query options to request
      req.queryOptions = queryOptions;
      next();
    } catch (error) {
      next(error);
    }
  };
};
