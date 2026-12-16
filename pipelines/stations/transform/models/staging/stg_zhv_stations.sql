select dhid, name, lat, lon, municipality_code, municipality, authority
from {{ source('raw', 'zhv_stations') }}
where lat is not null and lon is not null
