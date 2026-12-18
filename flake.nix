{
  description = "Phenyl development environment (Node.js, pnpm, MongoDB for the @phenyl/mongodb tests)";

  # The channel tarball is used instead of `github:NixOS/nixpkgs` so the flake
  # can also be locked and fetched where only plain HTTPS is available.
  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-26.11/nixexprs.tar.xz";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f (
            import nixpkgs {
              inherit system;
              # MongoDB Community Server is SSPL-licensed (unfree in nixpkgs).
              # Allow only that package instead of allowUnfree = true.
              config.allowUnfreePredicate = pkg: builtins.elem (nixpkgs.lib.getName pkg) [ "mongodb-ce" ];
            }
          )
        );
    in
    {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_26
            # pnpm switches itself to the version in package.json#packageManager.
            pkgs.pnpm
            pkgs.mongodb-ce
            pkgs.mongosh
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt-rfc-style);
    };
}
