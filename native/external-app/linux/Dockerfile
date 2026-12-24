# Build on AlmaLinux 8 with gcc-toolset-11 to match the glibc 2.28 baseline in
# scripts/linux-native/compat.js while avoiding GCC 8's libstdc++fs ABI crash.
FROM almalinux:8-minimal
SHELL ["/bin/bash", "-lc"]
RUN microdnf install -y gcc-toolset-11-gcc-c++ gcc-toolset-11-libstdc++-devel pkgconf-pkg-config glib2-devel gdk-pixbuf2-devel && microdnf clean all
COPY include /include
COPY source /src
RUN source /opt/rh/gcc-toolset-11/enable && g++ -std=c++17 -O2 -shared -fPIC -pthread -DNAPI_VERSION=8 -DNAPI_CPP_EXCEPTIONS -I/include/node-api-headers -I/include/node-addon-api /src/addon.cpp /src/linux/externalApp.cpp /src/linux/icons.cpp -o /external-app.node $(pkg-config --cflags --libs gio-unix-2.0 gdk-pixbuf-2.0) -ldl
CMD ["cp", "/external-app.node", "/out/external-app.node"]
