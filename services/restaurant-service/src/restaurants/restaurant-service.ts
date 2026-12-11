import type { Restaurant } from "../generated/prisma/client.js";
import type { Page, RestaurantRepository, Viewer } from "./restaurant-repository.js";
import type { ListQuery, RestaurantInput, StatusInput } from "./schemas.js";

/**
 * Use cases. Thin on purpose: the rules are WHERE clauses in the repository.
 * Phase 6 adds "publish RestaurantPublished / RestaurantSuspended" here, in
 * exactly one place, so the menu and search services can react.
 */
export class RestaurantService {
  constructor(private readonly restaurants: RestaurantRepository) {}

  browse(query: ListQuery): Promise<Page<Restaurant>> {
    return this.restaurants.listPublic(query);
  }

  mine(ownerId: string): Promise<Restaurant[]> {
    return this.restaurants.listByOwner(ownerId);
  }

  get(id: string, viewer: Viewer | undefined): Promise<Restaurant> {
    return this.restaurants.findVisible(id, viewer);
  }

  register(ownerId: string, input: RestaurantInput): Promise<Restaurant> {
    return this.restaurants.create(ownerId, input);
  }

  update(ownerId: string, id: string, input: RestaurantInput): Promise<Restaurant> {
    return this.restaurants.update(ownerId, id, input);
  }

  changeStatus(viewer: Viewer, id: string, input: StatusInput): Promise<Restaurant> {
    return this.restaurants.changeStatus(viewer, id, input.status);
  }

  remove(ownerId: string, id: string): Promise<void> {
    return this.restaurants.deleteDraft(ownerId, id);
  }
}
