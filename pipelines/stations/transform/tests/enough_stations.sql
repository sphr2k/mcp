-- The zHV has about 290 000 stations; far fewer means a truncated or changed input.
select count(*) as n from {{ ref('stations') }} having count(*) < 250000
