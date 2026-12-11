import { NotFoundError } from "@foodflow/common";
import type { Address, Profile } from "../generated/prisma/client.js";
import type { AddressRepository } from "./address-repository.js";
import type { ProfileRepository } from "./profile-repository.js";
import type { AddressInput, UpdateProfileInput } from "./schemas.js";

/**
 * Use cases. Thin today because the rules live in the repositories' WHERE
 * clauses and transactions; it exists so the router never touches Prisma and
 * so Phase 6 can add "publish ProfileUpdated" in exactly one place.
 */
export class ProfileService {
  constructor(
    private readonly profiles: ProfileRepository,
    private readonly addresses: AddressRepository,
  ) {}

  me(userId: string): Promise<Profile> {
    return this.profiles.getOrCreate(userId);
  }

  updateMe(userId: string, input: UpdateProfileInput): Promise<Profile> {
    return this.profiles.update(userId, input);
  }

  /** Admin read of someone else's profile. No lazy creation: absence is an answer. */
  async getProfile(userId: string): Promise<Profile> {
    const profile = await this.profiles.findById(userId);
    if (!profile) throw new NotFoundError("Profile", userId);
    return profile;
  }

  listAddresses(userId: string): Promise<Address[]> {
    return this.addresses.list(userId);
  }

  addAddress(userId: string, input: AddressInput): Promise<Address> {
    return this.addresses.create(userId, input);
  }

  updateAddress(userId: string, id: string, input: AddressInput): Promise<Address> {
    return this.addresses.update(userId, id, input);
  }

  removeAddress(userId: string, id: string): Promise<void> {
    return this.addresses.delete(userId, id);
  }
}
