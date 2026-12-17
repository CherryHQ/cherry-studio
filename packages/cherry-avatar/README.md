# `@cherrystudio/cherry-avatar`

Platform-independent animated Cherry IP vector avatars (character shapes, palettes, and spring motion) shared across Cherry Studio Desktop and Mobile.

Host applications choose the avatar state from their own message data; the package takes that state as input.

Each host application renders the returned SVG geometry and palette primitives using its native renderer (`React` DOM SVG on Desktop, `react-native-svg` + Uniwind on Mobile).
