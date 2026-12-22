/**
 * Links a road to the vehicle driving on it, so an autopilot created with only the road
 * (`createAutopilot(road)`) can still read that vehicle's steering map and wheel contact.
 * One vehicle per road object; the most recently created one wins. Pass `vehicle` in the
 * autopilot options to link explicitly (several cars on one road).
 */
import type { RoadPath, VehicleState } from '../app/types';
import type { CarSetup } from './setup';

/** What the autopilot reads from its vehicle. */
export interface AutopilotVehicle {
  readonly setup: CarSetup;
  state(): VehicleState;
  telemetry(): { readonly steerLock: number; readonly steerAssist: number; readonly wheelsInContact: number };
}

const byRoad = new WeakMap<RoadPath, AutopilotVehicle>();

export function linkVehicle(road: RoadPath, vehicle: AutopilotVehicle): void {
  byRoad.set(road, vehicle);
}

export function unlinkVehicle(road: RoadPath, vehicle: AutopilotVehicle): void {
  if (byRoad.get(road) === vehicle) byRoad.delete(road);
}

export function linkedVehicle(road: RoadPath): AutopilotVehicle | undefined {
  return byRoad.get(road);
}
