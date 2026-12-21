# @phenylene/api-explorer
Automatically renders API explorer pages like [swagger UI](https://github.com/swagger-api/swagger-ui).

![screenshot.png](https://github.com/tainakanchu/phenyl/raw/HEAD/modules/api-explorer/examples/screenshot.png)

## Install
```
npm install @phenylene/api-explorer
```

## Usage
```js
const PhenylApiExplorer = require('@phenylene/api-explorer').default

const server = new PhenylHttpServer(http.createServer(), {
  // ...
  customRequestHandler: new PhenylApiExplorer(functionalGroup, { path: '/explorer' }).handler,
})
```

Or ES6:

```js
import PhenylApiExplorer from '@phenylene/api-explorer'

// ...
```

For more details, please refer [our example](https://github.com/tainakanchu/phenyl/tree/HEAD/modules/api-explorer/examples).

## LICENSE
Apache License 2.0
