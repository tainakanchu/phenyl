{
  description = "Phenyl development environment (Node.js, pnpm, MongoDB for the @phenylene/mongodb tests)";

  # The channel tarball is used instead of `github:NixOS/nixpkgs` so the flake
  # can also be locked and fetched where only plain HTTPS is available.
  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-26.11/nixexprs.tar.xz";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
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

      # Older MongoDB release series for testing @phenylene/mongodb against the
      # server versions MongoDB Atlas runs (see docs/adr/0013). nixpkgs only
      # carries the newest series (pkgs.mongodb-ce), so these reuse its
      # derivation with the official binaries from fastdl.mongodb.org. The
      # hashes are the sha256 sums published in
      # https://downloads.mongodb.org/full.json.
      # 6.0 and 7.0 have no Ubuntu 24.04 build; the 22.04 one is patched the
      # same way. 6.0 (end of life on Atlas since 2025-07-31) has no macOS
      # arm64 build, so its package and shell exist on Linux only; it is
      # kept while a cluster may still run it during the upgrade.
      mongodbSeries = {
        "6_0" = {
          version = "6.0.30";
          # 6.0 still links liblzma.
          extraBuildInputs = pkgs: [ pkgs.xz ];
          sources = {
            "x86_64-linux" = {
              url = "https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2204-6.0.30.tgz";
              hash = "sha256-Bz4+W5UV3qqp3pwKNXlPM+qUyG6xWK3mjGhmE3cIf60=";
            };
            "aarch64-linux" = {
              url = "https://fastdl.mongodb.org/linux/mongodb-linux-aarch64-ubuntu2204-6.0.30.tgz";
              hash = "sha256-DmDglCIEkp3MCDoiWngGuRsoeD0+zsG/liP+oxPHt4g=";
            };
          };
        };
        "7_0" = {
          version = "7.0.50";
          sources = {
            "x86_64-linux" = {
              url = "https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2204-7.0.50.tgz";
              hash = "sha256-IOQeJSlGxj+X7b8RHX0ZscnN49zOUsgigia7W3ys1yk=";
            };
            "aarch64-linux" = {
              url = "https://fastdl.mongodb.org/linux/mongodb-linux-aarch64-ubuntu2204-7.0.50.tgz";
              hash = "sha256-4GHOief4pDdoaYxSTfSHrHrw44G9NQV5qvhh7Zn6xCc=";
            };
            "aarch64-darwin" = {
              url = "https://fastdl.mongodb.org/osx/mongodb-macos-arm64-7.0.50.tgz";
              hash = "sha256-Hxtx4diyiN6NhUyjj3oXbR0CTfsf/+IBXhGFcjJZkJc=";
            };
          };
        };
        "8_0" = {
          version = "8.0.40";
          sources = {
            "x86_64-linux" = {
              url = "https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2404-8.0.40.tgz";
              hash = "sha256-7ao8prAu6fSLmA+9Q1tGNwHcJKiBvQcXOSQdSq2vqfo=";
            };
            "aarch64-linux" = {
              url = "https://fastdl.mongodb.org/linux/mongodb-linux-aarch64-ubuntu2404-8.0.40.tgz";
              hash = "sha256-cHGNNTdpxlJcZWkGn//6lRKtIc2x9I/Y397jOPBrVNo=";
            };
            "aarch64-darwin" = {
              url = "https://fastdl.mongodb.org/osx/mongodb-macos-arm64-8.0.40.tgz";
              hash = "sha256-/OYa7TVDy9DPFXgTB0Ky3yHThLx86uOjEPIQnHFr8BU=";
            };
          };
        };
      };

      mongodbPackages =
        pkgs:
        let
          inherit (pkgs.stdenv.hostPlatform) system;
          # A series without a binary for this system is left out.
          available = nixpkgs.lib.filterAttrs (_: spec: spec.sources ? ${system}) mongodbSeries;
          package =
            spec:
            pkgs.mongodb-ce.overrideAttrs (
              finalAttrs: old: {
                inherit (spec) version;
                buildInputs = old.buildInputs ++ (spec.extraBuildInputs or (_: [ ])) pkgs;
                # meta.platforms and the update script read passthru.sources.
                passthru = old.passthru // {
                  sources = nixpkgs.lib.mapAttrs (_: pkgs.fetchurl) spec.sources;
                };
                src = finalAttrs.passthru.sources.${system};
              }
            );
        in
        nixpkgs.lib.mapAttrs' (
          series: spec: nixpkgs.lib.nameValuePair "mongodb-${series}" (package spec)
        ) available;

      devShellWith =
        pkgs: mongod:
        pkgs.mkShell {
          packages = [
            pkgs.nodejs_26
            # pnpm switches itself to the version in package.json#packageManager.
            pkgs.pnpm
            mongod
            pkgs.mongosh
          ];
          # Checked by modules/mongodb/test/driver-contract.test.ts.
          PHENYL_EXPECTED_MONGODB_VERSION = mongod.version;
        };
    in
    {
      packages = forAllSystems (pkgs: mongodbPackages pkgs // { mongodb-8_3 = pkgs.mongodb-ce; });

      # `nix develop` uses the newest MongoDB (nixpkgs' mongodb-ce, 8.3);
      # `nix develop .#mongodb-7_0` / `.#mongodb-8_0` (and `.#mongodb-6_0` on
      # Linux) the Atlas series.
      devShells = forAllSystems (
        pkgs:
        let
          shells = nixpkgs.lib.mapAttrs (_: devShellWith pkgs) (
            self.packages.${pkgs.stdenv.hostPlatform.system}
          );
        in
        shells // { default = shells.mongodb-8_3; }
      );

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
