import { Type } from 'typebox';
import { STATUSES } from '../state-machine.ts';

export const Lat = Type.Number({ minimum: -90, maximum: 90 });
// Redis GEO covers latitudes up to about 85 degrees; no city is further north.
export const PingLat = Type.Number({ minimum: -85, maximum: 85 });
export const Lng = Type.Number({ minimum: -180, maximum: 180 });
export const LatLng = Type.Object({ lat: Lat, lng: Lng });
export const Id = Type.String({ description: 'UUID' });
export const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(t: T) => Type.Union([t, Type.Null()]);
const Time = Type.String({ format: 'date-time' });

export const ErrorBody = Type.Object({
  error: Type.Object({
    code: Type.String({ examples: ['ILLEGAL_TRANSITION'] }),
    message: Type.String(),
    details: Type.Optional(Type.Unknown()),
    request_id: Type.String(),
  }),
});
export const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, ErrorBody]));

export const StatusEnum = Type.Union(STATUSES.map((s) => Type.Literal(s)));
export const OrderBody = Type.Object({
  id: Id,
  status: StatusEnum,
  total: Type.Number({ description: 'Major currency units, e.g. 249.5' }),
  payment_status: Type.String({ description: 'PENDING, PAID, FAILED or REFUND_PENDING' }),
  customer_id: Id,
  restaurant_id: Id,
  rider_id: Nullable(Id),
  items: Type.Array(Type.Object({ menu_item_id: Nullable(Id), name: Type.String(), quantity: Type.Integer(), price: Type.Number() })),
  pickup: LatLng,
  dropoff: LatLng,
  promised_at: Time,
  created_at: Time,
  paid_at: Nullable(Time),
  accepted_at: Nullable(Time),
  ready_at: Nullable(Time),
  assigned_at: Nullable(Time),
  picked_up_at: Nullable(Time),
  delivered_at: Nullable(Time),
  cancelled_at: Nullable(Time),
});
export const Live = {
  rider_location: Nullable(Type.Object({ lat: Lat, lng: Lng, at: Time, online: Type.Boolean() })),
  eta_seconds: Nullable(Type.Integer()),
  eta_at: Nullable(Time),
};
export const bearer = [{ bearerAuth: [] }];
