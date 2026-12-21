# @phenylene/standards

Standards has templates for user definition.

## example
You can define authentication and authorization by extending StandardUserDefinition.
See [here](../rest-api/README.md) for how to create a PhenylRestApi instance using the userDefinition.

```js
import { StandardUserDefinition } from "@phenylene/standards";
import { EntityDefinition } from "@phenylene/interfaces";

class UserDefinition extends StandardUserDefinition {
  constructor(entityClient) {
    super({
      entityClient,
      accountPropName: "email",
      passwordPropName: "password",
      ttl: 1000 * 60 * 60,
    });
  }
}

class NonUserDefinition implements EntityDefinition {
  constructor(entityClient) {
    super({ entityClient });
  }

  async authorize(reqData) {
    const { authType } = reqData.payload;

    if (authType !== "user") {
      return false;
    }

    switch (reqData.method) {
      case "find": {
        if (authType === "user") {
          return true;
        }
        return false;
      }
      default: {
        return false;
      }
    }
  }
}
```
## passwordPropName

`passwordPropName` (default `"password"`) is the DocumentPath of the password
in the user entity: `"auth.password"` is `password` in the object at `auth`.
`StandardUserDefinition` encrypts the password with `encrypt` (default
power-crypt) before it is stored, and removes it from the entities and the
pulled / pushed operations of responses. `encrypt` must be deterministic:
login finds the user by the encrypted password, and a resent push is
deduplicated by its encrypted operations.

Set the password with a value to insert, or with an update (or push)
operation of one of these forms:

- `$set` (or an operation without operators) whose key is the password path
  or a parent of it: `{$set: {"auth.password": p}}`, `{$set: {auth: {password: p}}}`;
- `$append` of an object at a parent of it: `{$append: {auth: {password: p}}}`.

Login reads the password from the credentials under `passwordPropName`
itself: `{email, "auth.password": p}`.

Any other operation that would write the password is rejected with a
`BadRequest` error and nothing is written:

- keys that memory-db and MongoDB read differently, such as `".password"`,
  `"password."`, `"auth..password"`, positional operators (`"accounts.$[].password"`)
  or a dotted name in an `$append` object (`{$append: {auth: {"x.password": p}}}`
  for `"auth.x.password"`);
- `$inc`, `$min`, `$max`, `$mul`, `$bit`, `$currentDate`, `$push`, `$addToSet`
  on the password or a parent of it, `$append` of a non-object, and `$set`
  below the password (`"password.x"`);
- `$rename` from or to the password or a parent of it;
- `$pull`, `$pullAll`, `$pop` on an array that is a parent of the password
  (they would shift another element to the password path).
- `$unset` below the password (`"password."`, `"password[0]"`).

On an array, MongoDB reads a name of digits with leading zeros as an index
(`"accounts.00"` is `accounts[0]`); such keys are compared as that index.

The type of the password is not checked: a non-string value is passed to
`encrypt` as before, and a falsy one (`""`, `0`, `null`) is stored as it is.
Check the type in `validate` to accept strings only.

`$unset` of the password or a parent of it is allowed. A name containing an escaped dot (`"auth\\.password"`)
works with memory-db only. See "Password encryption fixes" in `docs/migration.md`
of the repository for the history of these rules.
