import { DEFAULT_INSTANCE_WEIGHT } from '@/client/registry-client.constants';
import type { ServiceInstance } from '@/client/registry-client.options';

export class WeightedStrategy {
  select(instances: ServiceInstance[]): ServiceInstance | null {
    const totalWeight = instances.reduce(
      (sum, instance) => sum + (instance.weight ?? DEFAULT_INSTANCE_WEIGHT),
      0,
    );
    if (!totalWeight) return null;
    let rand = Math.random() * totalWeight;

    for (const instance of instances) {
      const weight = instance.weight ?? DEFAULT_INSTANCE_WEIGHT;
      if (rand < weight) return instance;
      rand -= weight;
    }
    return null;
  }
}
