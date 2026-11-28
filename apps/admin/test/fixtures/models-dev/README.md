# models.dev fixtures

Model files of the [models.dev](https://github.com/anomalyco/models.dev)
catalog (MIT License, Copyright (c) 2025 models.dev), recorded at commit
`fabb3f5de3d6505ada8e3b0ca95e820aa8544201` from
`https://raw.githubusercontent.com/anomalyco/models.dev/<commit>/providers/<provider>/models/<model>.toml`
and trimmed to their cost. Each file is named `<provider>--<model>.toml`.
They hold the catalog's public list prices, never an operator's price.

The tests serve them through a fake `fetch`: no test reaches the network
(ADR 0028).
